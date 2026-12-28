import type { ConversationSource } from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../../agents/definition.js";
import type { IdleMode } from "../../db/kernel-schema.js";
import type { RunAbortDetail, RunAbortReason } from "../abort.js";
import type { CompactOrigin } from "../compaction.service.js";
import { RunError } from "../model-call.js";
import type { RunWorkerHost } from "./host.js";
import type { ActiveRun, ExecResult } from "./types.js";

/** Subset of a loaded run row required for compaction execution. */
export interface CompactionRunRow {
  id: string;
  status: string;
  agent_version: number;
  trigger_account_id: string;
  trigger_seq: string;
  started_at: Date | null;
  compact_origin: CompactOrigin | null;
  idle_mode: IdleMode | null;
}

/** Subset of a loaded conversation required for compaction execution. */
export interface CompactionConversation {
  id: string;
  org_id: string;
  agent_id: string;
  source: ConversationSource;
}

interface CompactionAbortState {
  by: string | null | undefined;
  detail: RunAbortDetail | undefined;
  reason: RunAbortReason | undefined;
}

/** Starts a queued compaction run: appends `run_started` and marks the run running. */
async function startQueuedCompaction(
  host: RunWorkerHost,
  run: CompactionRunRow,
  conversationId: string,
  agent: AgentDefinition,
  saved: AgentDefinition | undefined,
  origin: CompactOrigin,
): Promise<{ terminal: true } | { terminal: false; agent: AgentDefinition }> {
  const runId = run.id;
  let effectiveAgent = agent;
  const existingStart = await host.eventLog.findByIdem(conversationId, `run_started:${runId}`);
  if (!existingStart) {
    await host.hooks?.beforeRunStarted?.(runId, conversationId);
    const started = await host.appendRunStarted(conversationId, run, effectiveAgent, saved, origin);
    // a stop that ended the run meanwhile (a queued run's direct abort) wins
    if (started.terminal) return { terminal: true };
    effectiveAgent = started.agent;
    if (started.toSeq !== undefined) await host.eventLog.notify(conversationId, started.toSeq);
  }
  await host.hooks?.beforeRunning?.(runId, conversationId);
  // never over a terminal status: a run finished meanwhile stays finished
  const updated = await host.markRunning(runId);
  if (updated === undefined) return { terminal: true };
  return { terminal: false, agent: effectiveAgent };
}

/** Translates a compaction failure or abort into its `ExecResult` and terminal event. */
async function handleCompactionError(
  host: RunWorkerHost,
  err: unknown,
  conversationId: string,
  runId: string,
  state: ActiveRun,
  abortState: CompactionAbortState,
): Promise<ExecResult> {
  if (state.abandoned) return "abandoned";
  if (state.leaseLost) return "interrupted";
  if (abortState.by === undefined) {
    // a shutdown abort: nothing terminal, the job goes back for another replica
    if (state.shutdown.signal.aborted) return "interrupted";
    if (!(err instanceof RunError)) throw err;
    await host.finish(conversationId, runId, "failed", null, {
      type: "run_failed",
      payload: {
        error: {
          code: err.code,
          message: err.message,
          ...(err.budgetDetail && { budget: err.budgetDetail }),
        },
      },
    });
    return "finished";
  }
  await host.finish(conversationId, runId, "aborted", null, {
    type: "run_aborted",
    // input preempted an idle run (idle compaction spec §5.2): no account, no queue pause
    payload:
      abortState.reason === "superseded"
        ? { byAccountId: null, reason: "superseded" }
        : {
            byAccountId: abortState.by,
            reason: "user",
            ...(abortState.detail !== undefined && { detail: abortState.detail }),
          },
  });
  return "finished";
}

/**
 * A compaction run (context compaction spec §4.7, a person's; idle compaction spec §5.1, the
 * idle job's): starts it (`run_started` with `trigger: "compact"`, and `compactOrigin: "idle"`
 * for an idle one; no skills/run/plugin context — nothing reaches the model as a request), runs
 * the shared compaction execution with the conversation's effective definition (an idle run
 * requires the in-context summary and never falls back to the transcript), and writes the
 * terminal state. The run records the summary and its usage only; nothing is absorbed and no
 * model step runs. A person's stop aborts it (`run_aborted`, no partial summary), and so does
 * input preempting an idle run (`reason: "superseded"`, no account); a shutdown or a lost lease
 * leaves it to another replica.
 */
export async function executeCompactionRun(
  host: RunWorkerHost,
  run: CompactionRunRow,
  conv: CompactionConversation,
  initialAgent: AgentDefinition,
  saved: AgentDefinition | undefined,
  startedAt: Date | null,
  state: ActiveRun,
): Promise<ExecResult> {
  const runId = run.id;
  const conversationId = conv.id;
  const origin = run.compact_origin;
  if (origin === null) throw new Error(`Missing origin for compact run ${runId}`);

  let agent = initialAgent;
  if (run.status === "queued" || startedAt === null) {
    const started = await startQueuedCompaction(host, run, conversationId, agent, saved, origin);
    if (started.terminal) return "finished";
    agent = started.agent;
  }

  // the conversation lock is held: nothing absorbed the trigger seq meanwhile, and the summary
  // request's boundary is the current consumed position
  const { consumed_seq } = await host.db
    .selectFrom("conversations")
    .select("consumed_seq")
    .where("id", "=", conversationId)
    .where("org_id", "=", conv.org_id)
    .executeTakeFirstOrThrow();

  const ac = new AbortController();
  const abortState: CompactionAbortState = {
    by: undefined,
    detail: undefined,
    reason: undefined,
  };
  const unwatch = await host.abort.watch(runId, (by, detail, reason) => {
    abortState.by = by;
    abortState.detail = detail;
    abortState.reason = reason;
    ac.abort();
  });
  // a shutdown (or a lost lease, which aborts this signal too) stops at the stream boundary
  const stopForShutdown = () => ac.abort();
  state.shutdown.signal.addEventListener("abort", stopForShutdown, { once: true });
  // the shutdown may have begun before the listener was added (it would never fire): leave the
  // run to another replica instead of compacting through the stop
  if (state.shutdown.signal.aborted) {
    state.shutdown.signal.removeEventListener("abort", stopForShutdown);
    await unwatch().catch((err) => host.log.warn("abort unwatch failed", { runId, err }));
    return "interrupted";
  }

  try {
    await host.compaction.force(
      {
        orgId: conv.org_id,
        conversationId,
        runId,
        accountId: run.trigger_account_id,
        agentId: conv.agent_id,
        agent,
        agentVersion: run.agent_version,
        source: conv.source,
        conversationKind: "chat",
        absorbedUpToSeq: Number(consumed_seq),
        signal: ac.signal,
      },
      // R13: an idle run never sets `manual`; it runs in the mode it was armed in (a row from
      // before 0200 has none: cache, the in-context summary or nothing)
      origin === "idle" ? { origin, idleMode: run.idle_mode ?? "cache" } : { origin },
    );
  } catch (err) {
    return await handleCompactionError(host, err, conversationId, runId, state, abortState);
  } finally {
    await unwatch().catch((err) => host.log.warn("abort unwatch failed", { runId, err }));
    state.shutdown.signal.removeEventListener("abort", stopForShutdown);
  }

  if (state.abandoned) return "abandoned";
  if (state.leaseLost) return "interrupted";
  // a failed compaction is still a finished compact run: it wrote `compaction_failed` and the
  // next step falls back to the fit guard, exactly as after an automatic one
  await host.finish(conversationId, runId, "completed", null, {
    type: "run_finished",
    payload: { reason: "completed", consumedUpToSeq: Number(consumed_seq) },
  });
  return "finished";
}
