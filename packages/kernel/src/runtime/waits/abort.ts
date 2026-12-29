import type { AppendEvent, EventLog } from "../../conversations/event-log.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import {
  type ApprovalsService,
  GIT_ASK_CANCELLED_NOTE,
  type KeptToolResult,
  NETWORK_ASK_CANCELLED_NOTE,
} from "../../tools/approvals.service.js";
import {
  APPROVAL_CANCELLED_TEXT,
  INPUT_CANCELLED_TEXT,
  RUN_STOPPED_TEXT,
  type ToolPipeline,
  withLeakedOnCard,
} from "../../tools/pipeline.js";
import type { QuestionsService } from "../../tools/questions.service.js";
import type { RunAbortDetail } from "../abort.js";
import { assistantIdemKey } from "../model-call.js";
import type { RunFinish } from "../run-finish.js";
import { lockWaitRowsIn } from "../run-jobs.js";
import type { StoppedResult } from "./types.js";

export interface AbortWaitingDeps {
  eventLog: EventLog;
  approvals: Pick<ApprovalsService, "cancelPendingIn">;
  questions: Pick<QuestionsService, "cancelPendingIn">;
  pipeline: Pick<ToolPipeline, "stopOpenAgentCalls">;
  finisher: Pick<RunFinish, "finishIn">;
}

/** `abortWaiting`'s transaction body; the open `Agent` calls it wrote go back through `st`. */
// org-filter: stops a run by kernel-resolved ids (ConversationsService.abort checked the org, or
// a tree stop / timeout / offboarding job); wait rows are read by that run's id
export async function abortWaitingRunIn(
  db: KernelSchemaDb,
  deps: AbortWaitingDeps,
  conversationId: string,
  runId: string,
  byAccountId: string | null,
  detail: RunAbortDetail | undefined,
  st: { stopped?: { fire: () => void } },
): Promise<number | null> {
  await db
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  await lockWaitRowsIn(db, runId);
  const run = await db
    .selectFrom("runs")
    .select("status")
    .where("id", "=", runId)
    .where("conversation_id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (run?.status !== "waiting") return null;
  await deps.approvals.cancelPendingIn(runId);
  await deps.questions.cancelPendingIn(runId);
  // Collect all calls involved in approvals/questions for this run (not only those just cancelled):
  // calls whose decision was submitted before resume happened also lack results and receive
  // cancellation notices (existing results are deduplicated by idemKey). When the same call had
  // an approval followed by a question, the question overrides the approval.
  const cancelled = new Map<string, StoppedResult>();
  const steps = new Set<number>();
  await collectCancelledApprovals(db, conversationId, runId, cancelled, steps);
  const consumed = await collectCancelledQuestions(db, runId, cancelled, steps);
  // a run waiting on its fork invocation's sub-agent: the report (`pairStoppedForks`)
  const agents = await deps.pipeline.stopOpenAgentCalls(runId);
  for (const step of agents.steps) steps.add(step);
  const results = await buildStoppedResults(
    db,
    conversationId,
    runId,
    [...steps],
    cancelled,
    agents?.callIds,
  );
  if (results.length > 0) await deps.eventLog.appendIn(conversationId, results);
  st.stopped = agents;
  return deps.finisher.finishIn({
    conversationId,
    runId,
    status: "aborted",
    consumed,
    event: {
      type: "run_aborted",
      payload: { byAccountId, reason: "user", ...(detail !== undefined && { detail }) },
    },
  });
}

/** Builds the stopped tool result for a cancelled approval row. */
function cancelledApprovalResult(a: {
  tool_key: string;
  kind: string;
  detail: unknown;
}): StoppedResult {
  // a network or git ask's command already ran: its kept result, then why access stays
  // blocked or the push was not made (network ask-to-allow spec §6.7)
  const kept =
    a.kind === "network" || a.kind === "git"
      ? (a.detail as { result?: KeptToolResult } | null)?.result
      : null;
  if (kept) {
    const note = a.kind === "git" ? GIT_ASK_CANCELLED_NOTE : NETWORK_ASK_CANCELLED_NOTE;
    return {
      toolKey: a.tool_key,
      text: `${kept.content}\n\n${note}`,
      isError: kept.isError,
    };
  }
  const leakedFields =
    a.kind === "tool" || a.kind === "secure_input"
      ? (a.detail as { leakedFields?: string[] } | null)?.leakedFields
      : undefined;
  return {
    toolKey: a.tool_key,
    // a tool ask or secure input whose card refused a person's value as leaked says so (§4.5)
    text: withLeakedOnCard(APPROVAL_CANCELLED_TEXT, leakedFields),
  };
}

/** Collects cancelled approval results and their steps for a stopping run. */
// org-filter: called under the run lock from abortWaitingRunIn
async function collectCancelledApprovals(
  db: KernelSchemaDb,
  conversationId: string,
  runId: string,
  cancelled: Map<string, StoppedResult>,
  steps: Set<number>,
): Promise<void> {
  const approvals = await db
    .selectFrom("approvals")
    .select(["id", "call_id", "tool_key", "kind", "detail"])
    .where("run_id", "=", runId)
    .orderBy("created_at")
    .orderBy("attempt")
    .execute();
  for (const a of approvals) {
    cancelled.set(a.call_id, cancelledApprovalResult(a));
    const step = await approvalStep(db, conversationId, a.id);
    if (step !== null) steps.add(step);
  }
}

/** Collects cancelled question results, their steps, and the loop-decision consumed cursor. */
// org-filter: called under the run lock from abortWaitingRunIn
async function collectCancelledQuestions(
  db: KernelSchemaDb,
  runId: string,
  cancelled: Map<string, StoppedResult>,
  steps: Set<number>,
): Promise<number | null> {
  const questions = await db
    .selectFrom("questions")
    .select(["call_id", "attempt", "spec"])
    .where("run_id", "=", runId)
    .orderBy("created_at")
    .execute();
  let consumed: number | null = null;
  for (const q of questions) {
    // A loop decision stores the previous completed step's cursor. Never invent a
    // cancelled tool result for it, or absorb messages that arrived during the wait.
    if (q.attempt === 0) {
      const { state } = q.spec as { state: { consumedUpToSeq: number } };
      consumed = Math.max(consumed ?? 0, state.consumedUpToSeq);
      continue;
    }
    const spec = q.spec as { toolKey?: string; step?: number };
    cancelled.set(q.call_id, { toolKey: spec.toolKey ?? "", text: INPUT_CANCELLED_TEXT });
    if (typeof spec.step === "number") steps.add(spec.step);
  }
  return consumed;
}

/** Step recorded on the approval's `approval_requested` event. */
// org-filter: conversationId is the run's conversation verified in its org by the wait caller
async function approvalStep(
  db: KernelSchemaDb,
  conversationId: string,
  approvalId: string,
): Promise<number | null> {
  const ev = await db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", conversationId)
    .where("idem_key", "=", `approval_requested:${approvalId}`)
    .executeTakeFirst();
  const step = (ev?.payload as { step?: unknown } | undefined)?.step;
  return typeof step === "number" ? step : null;
}

/**
 * For a run aborted while waiting: appends a `tool_result` for every call in those steps
 * (already-recorded results are deduplicated by idemKey), using the cancellation note for waiting
 * calls and the not-executed text for subsequent unexecuted calls.
 */
// org-filter: conversationId is the stopping run's conversation verified in its org
async function buildStoppedResults(
  db: KernelSchemaDb,
  conversationId: string,
  runId: string,
  steps: number[],
  cancelled: Map<string, StoppedResult>,
  /** Calls whose result the caller writes itself (open `Agent` calls). */
  skip: ReadonlySet<string> = new Set(),
): Promise<AppendEvent[]> {
  const out: AppendEvent[] = [];
  for (const step of steps.sort((a, b) => a - b)) {
    const msg = await db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", conversationId)
      .where("idem_key", "=", assistantIdemKey(runId, step))
      .executeTakeFirst();
    const content = (msg?.payload as { content?: unknown[] } | undefined)?.content ?? [];
    for (const b of content as { type: string; id?: string; name?: string }[]) {
      if (b.type !== "tool_call" || b.id === undefined || skip.has(b.id)) continue;
      const c = cancelled.get(b.id);
      out.push({
        type: "tool_result",
        runId,
        idemKey: `tool_result:${runId}:${b.id}`,
        payload: {
          step,
          callId: b.id,
          toolKey: c?.toolKey ?? b.name ?? "",
          content: c?.text ?? RUN_STOPPED_TEXT,
          isError: c?.isError ?? true,
        },
      });
    }
  }
  return out;
}
