import { typedInvocation } from "../../conversations/events.js";
import { ApiError } from "../../errors.js";
import type { CaseSnapshot } from "../snapshot.js";
import type { TrajectoryRun } from "../trajectory.js";

export interface EvalSetView {
  id: string;
  agentId: string;
  name: string;
  description: string;
  rubric: string | null;
  caseCount: number;
  createdAt: string;
}

export interface EvalCaseView {
  id: string;
  sourceConversationId: string;
  sourceRunId: string;
  agentVersion: number;
  title: string;
  replayableSteps: number;
  createdAt: string;
}

/** Eval set detail: the set itself plus all cases in insertion order (without snapshots). */
export interface EvalSetDetail extends EvalSetView {
  cases: EvalCaseView[];
}

/** Case detail: trajectory reconstructed from the snapshot (all runs in snapshot including prior history). */
export interface EvalCaseDetail {
  case: EvalCaseView;
  trajectory: TrajectoryRun[];
  /** A sub-agent's case: the parent call that dispatched its run (navigation only). */
  parent?: { conversationId: string; runId: string; callId: string };
  /** Phase D: a fork child's case: the skill a person invoked that the child ran. */
  invokedSkill?: { id: string; version: number; name: string };
}

export interface SampleInput {
  from?: string;
  to?: string;
  /** 1-50 */
  count: number;
  /** Defaults to `completed`; `any` = completed / failed / aborted. */
  status?: "completed" | "failed" | "any";
  /** Minimum number of tool calls in the run (counted by `tool_result` events). */
  minToolCalls?: number;
}

/** Case title: first 80 code points of the trigger message text. */
export const CASE_TITLE_CHARS = 80;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const setNotFound = () => new ApiError("eval.set_not_found", "Eval set not found");
export const caseNotFound = () => new ApiError("eval.case_not_found", "Eval case not found");
export const caseExists = () =>
  new ApiError("eval.case_exists", "This run is already a case in the eval set");
export const tooMany = (max: number) =>
  new ApiError("eval.too_many_cases", `An eval set holds at most ${max} cases`);

/** Errors skipped (counted in `skipped`) rather than aborting during sampling. */
export const SAMPLE_SKIPPABLE = new Set<string>([
  "eval.case_too_large",
  "eval.run_not_finished",
  "conversation.not_found",
]);

export const STATUSES: Record<
  NonNullable<SampleInput["status"]>,
  ("completed" | "failed" | "aborted")[]
> = {
  completed: ["completed"],
  failed: ["failed"],
  any: ["completed", "failed", "aborted"],
};

export type CaseRow = {
  id: string;
  source_conversation_id: string;
  source_run_id: string;
  agent_version: number;
  title: string;
  replayable_steps: number;
  created_at: Date;
};

export type SetViewRow = {
  id: string;
  agent_id: string;
  name: string;
  description: string;
  rubric: string | null;
  created_at: Date;
  case_count: string | null;
};

export const CASE_COLUMNS = [
  "id",
  "source_conversation_id",
  "source_run_id",
  "agent_version",
  "title",
  "replayable_steps",
  "created_at",
] as const;

export function toCaseView(r: CaseRow): EvalCaseView {
  return {
    id: r.id,
    sourceConversationId: r.source_conversation_id,
    sourceRunId: r.source_run_id,
    agentVersion: r.agent_version,
    title: r.title,
    replayableSteps: r.replayable_steps,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export function toSetView(r: SetViewRow): EvalSetView {
  return {
    id: r.id,
    agentId: r.agent_id,
    name: r.name,
    description: r.description,
    rubric: r.rubric,
    caseCount: Number(r.case_count ?? 0),
    createdAt: new Date(r.created_at).toISOString(),
  };
}

/**
 * The text of the snapshot run's trigger message (the latest `user_message` before its
 * `run_started`, never a template skill's invocation written after a sub-agent's task),
 * whitespace collapsed, first 80 characters.
 */
export function caseTitle(s: CaseSnapshot): string {
  const started = s.events.find((e) => e.type === "run_started" && e.runId === s.runId);
  const limit = started?.seq ?? Number.POSITIVE_INFINITY;
  let text = "";
  for (const e of s.events) {
    if (e.seq >= limit) break;
    if (e.type !== "user_message") continue;
    const payload = e.payload as {
      content?: { type: string; text?: string }[];
      skill?: { name: string; plugin?: string; arguments: string; template?: true };
      templateSkillNotice?: { name: string };
    };
    // A template sub-agent's skill (or the notice that it could not be read), written after its
    // task: the task titles the case
    if (payload.skill?.template || payload.templateSkillNotice !== undefined) continue;
    // A skill invocation: what the person typed, never the rendered skill (content[0])
    if (payload.skill !== undefined) {
      text = typedInvocation(payload.skill);
      continue;
    }
    const first = (payload.content ?? []).find((b) => b.type === "text");
    text = first?.text ?? "";
  }
  return Array.from(text.replace(/\s+/g, " ").trim()).slice(0, CASE_TITLE_CHARS).join("");
}
