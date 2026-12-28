import type { Locale } from "../../i18n";
import { messages } from "../../i18n";

// Sub-agents in the stream (spec §6.16.15: the group and its rows, agent map spec §9.5) and their
// pieces in the right panel and the properties panel. The data mirrors phase C (sub-agents spec
// §14): `SubagentView` from `GET /conversations/:id/subagents`, the parent-log events
// `subagent_dispatched` / `subagent_waiting` / `subagent_finished`, and the ephemeral
// `event: subagent_progress`. The components take plain rows; the mappers below turn the API
// shapes into rows.

/**
 * `SubagentView.status`: the latest child run's status; `limit` (from `subagent_finished` only):
 * it ended on its step or time limit or its tree's token budget, after handing back what it had.
 */
export type SubagentStatus =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "limit"
  | "failed"
  | "aborted";

/** `subagent_finished.status`. */
export type SubagentFinishStatus =
  | "completed"
  | "max_steps"
  | "max_duration"
  | "budget"
  | "max_output"
  | "aborted"
  | "timed_out"
  | "failed";

/** What a waiting sub-agent waits for (`subagent_waiting.kind`). */
export type SubagentWaitKind = "approval" | "input" | "connect" | "watch";

export type SubagentRowData = {
  /** The child conversation id (`subagentId`). */
  id: string;
  /** The kind tag (`agentType`). */
  agentType: string;
  /** The task name (the dispatch's `description`). */
  description: string;
  /** The dispatch prompt (the `Agent` call's `prompt`), the row's task prompt. */
  prompt?: string;
  /** The child's current tool summary (e.g. "Bash running check script"), from `subagent_progress`. */
  current?: string;
  /** Tokens the child used, when known. */
  tokens?: number;
  /**
   * The child runs in the background (absent: it does). A fork skill's child, and a child of a
   * log written before background sub-agents, ran in the foreground: no background label in its line.
   */
  background?: boolean;
  /**
   * There is a child to open (absent: there is). False for a call refused before any dispatch,
   * whose id is still the call key: its block has no open action.
   */
  openable?: boolean;
  /** Why the call was refused before any dispatch (the tool result), shown in its line. */
  refusal?: string;
  status: SubagentStatus;
  toolCalls: number;
  /** Epoch ms of the latest run's start. */
  startedAt?: number;
  /** Epoch ms of the latest run's end. */
  finishedAt?: number;
  /** The run's duration when known exactly (`subagent_finished.durationMs`). */
  durationMs?: number;
  waiting?: SubagentWaitKind;
};

// ── Mappers from the phase C API ────────────────────────────────────────────

/** The fields of phase C's `SubagentView` the rows use. */
export type SubagentViewLike = {
  id: string;
  agentType: string;
  description: string;
  status: SubagentStatus;
  toolCalls: number;
  startedAt: string;
  finishedAt: string | null;
  pendingApprovalIds: string[];
  pendingQuestionIds: string[];
  /** The pending questions that are watched waits (a subset of `pendingQuestionIds`). */
  watchedQuestionIds?: string[];
};

/** `subagent_progress` data, by `subagentId`. */
export type SubagentProgress = Record<
  string,
  { step: number; toolCalls: number; lastToolKey?: string }
>;

/**
 * A `subagent_finished.status` as the view's status: the token budget and the step / time limits
 * are `limit` (not a failure: the child handed back what it had); a wait timeout is a failure.
 */
export function subagentStatusOfFinish(s: SubagentFinishStatus): SubagentStatus {
  if (s === "completed" || s === "aborted") return s;
  if (s === "budget" || s === "max_steps" || s === "max_duration" || s === "max_output") {
    return "limit";
  }
  return "failed";
}

/** One `SubagentView` as a row. */
export function subagentRowFromView(v: SubagentViewLike): SubagentRowData {
  const row: SubagentRowData = {
    id: v.id,
    agentType: v.agentType,
    description: v.description,
    status: v.status,
    toolCalls: v.toolCalls,
    startedAt: Date.parse(v.startedAt),
  };
  if (v.finishedAt !== null) row.finishedAt = Date.parse(v.finishedAt);
  if (v.status === "waiting") row.waiting = subagentWaitKind(v);
  return row;
}

/**
 * What a waiting `SubagentView` waits for: an approval, else an answer (`watch` when every open
 * question is a watched wait), else a connection.
 */
export function subagentWaitKind(
  v: Pick<SubagentViewLike, "pendingApprovalIds" | "pendingQuestionIds" | "watchedQuestionIds">,
): SubagentWaitKind {
  if (v.pendingApprovalIds.length > 0) return "approval";
  if (v.pendingQuestionIds.length === 0) return "connect";
  const watched = v.watchedQuestionIds ?? [];
  return v.pendingQuestionIds.every((id) => watched.includes(id)) ? "watch" : "input";
}

/**
 * The rows of a conversation's sub-agents in child-creation order. The API lists the newest
 * first (pages concatenated in order), so the list is reversed; live progress raises the call
 * count of an unfinished row (it never lowers it, since the summary may be newer).
 */
export function subagentRowsFromViews(
  views: readonly SubagentViewLike[],
  progress: SubagentProgress = {},
): SubagentRowData[] {
  return [...views].reverse().map((v) => {
    const row = subagentRowFromView(v);
    const p = progress[v.id];
    if (p && v.finishedAt === null && p.toolCalls > row.toolCalls) row.toolCalls = p.toolCalls;
    return row;
  });
}

// ── Copy ────────────────────────────────────────────────────────────────────

/** What a waiting sub-agent waits for, as its row says it ("Waiting for approval"). */
export function subagentWaitingLabel(kind: SubagentWaitKind, locale: Locale): string {
  return messages[locale][`subagent.waiting.${kind}`];
}

export const isSubagentActive = (r: SubagentRowData): boolean =>
  r.status === "queued" || r.status === "running" || r.status === "waiting";

/** A finished row's time: its exact duration when known, else from its start to its end. */
export function endedMs(r: SubagentRowData): number | undefined {
  if (r.durationMs !== undefined) return r.durationMs;
  if (r.startedAt === undefined || r.finishedAt === undefined) return undefined;
  return r.finishedAt - r.startedAt;
}
