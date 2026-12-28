import { type AbsorbableEvent, isAbsorbable } from "../../conversations/events.js";
import type { RunAbortDetail } from "../abort.js";
import { runDeadline } from "../limits.js";
import type { LoopOutcome } from "../loop.js";
import { RunError, type StreamSink } from "../model-call.js";
import { ExecutionRevoked } from "../run-execution.js";
import { forkBoundary } from "../subagents/skill-fork.js";
import { executeCompactionRun } from "./compaction.js";
import { toLoopConversationKind } from "./helpers.js";
import type { RunWorkerHost } from "./host.js";
import { resolveRunSetup, startQueuedRun } from "./start.js";
import {
  type ActiveRun,
  type CompletedKind,
  type ExecResult,
  type LoadedRunRow,
  READ_PAGE,
  type RunConversation,
} from "./types.js";

/** Creates the `pendingAbsorbable` scanner bound to the current run's conversation lock. */
function createPendingAbsorbable(
  host: RunWorkerHost,
  conversationId: string,
  convKind: RunConversation["kind"],
  triggerSeq: number,
  startConsumed: number,
  recordAbsorbed: (seq: number) => void,
): (afterSeq: number) => Promise<AbsorbableEvent[]> {
  return async (afterSeq: number): Promise<AbsorbableEvent[]> => {
    // The loop reports absorption up to afterSeq (from checkpoint on resume, which may include
    // messages absorbed by an earlier process).
    recordAbsorbed(afterSeq);
    const out: AbsorbableEvent[] = [];
    let after = Math.max(afterSeq, startConsumed);
    for (;;) {
      const page = await host.eventLog.readAfter(conversationId, after, READ_PAGE);
      // messages and finished background tasks (spec 2026-11-05-background-bash-design §2.4)
      for (const e of page) if (isAbsorbable(e)) out.push(e);
      const last = page.at(-1);
      if (page.length < READ_PAGE || !last) break;
      after = last.seq;
    }
    // phase D run boundary: a fork invocation is absorbed only by the run it triggers, so it
    // always starts its own run (a chat's only; a child's task message is never cut)
    const kept = convKind === "chat" ? forkBoundary(out, triggerSeq) : out;
    for (const e of kept) recordAbsorbed(e.seq);
    return kept;
  };
}

/** Checks whether the run was triggered directly by a human web user message (not an automation or dispatch). */
async function isHumanRootTrigger(
  host: RunWorkerHost,
  conv: RunConversation,
  run: LoadedRunRow,
): Promise<boolean> {
  if (conv.kind !== "chat" || conv.source !== "web" || run.automation_run_id !== null) {
    return false;
  }
  const trigger = (await host.eventLog.readAfter(conv.id, Number(run.trigger_seq) - 1, 1))[0];
  return (
    trigger?.type === "user_message" &&
    trigger.seq === Number(run.trigger_seq) &&
    trigger.payload.authorAccountId === run.trigger_account_id &&
    !trigger.payload.schedule &&
    !trigger.payload.automationEvent &&
    !trigger.payload.dispatch
  );
}

/** Wraps the conversation stream sink so stale or abandoned executions emit no further deltas. */
function guardedSink(
  host: RunWorkerHost,
  conversationId: string,
  runId: string,
  state: ActiveRun,
): StreamSink {
  const sink = host.sinkFor(conversationId);
  return (delta) => {
    if (!state.lease.lost && !state.abandoned && host.active.get(runId) === state) {
      sink(delta);
    }
  };
}

/** Handles errors thrown by `AgentLoop.run`, settling non-revoked failures with `run_failed`. */
async function handleLoopError(
  host: RunWorkerHost,
  err: unknown,
  conversationId: string,
  runId: string,
  absorbed: number,
  state: ActiveRun,
): Promise<ExecResult> {
  if (state.abandoned) return "abandoned";
  if (state.leaseLost || err instanceof ExecutionRevoked) return "interrupted";
  const runErr =
    err instanceof RunError ? err : new RunError("run.internal", "The run failed unexpectedly");
  if (!(err instanceof RunError)) {
    host.log.error("agent loop threw", { conversationId, runId, err });
  }
  // Advance consumed_seq to what was absorbed even on failure so post-run ensureRun does not loop
  // infinitely on the same trigger message; the user sees run_failed and can retry.
  await host.finish(conversationId, runId, "failed", absorbed, {
    type: "run_failed",
    payload: {
      error: {
        code: runErr.code,
        message: runErr.message,
        ...(runErr.budgetDetail && { budget: runErr.budgetDetail }),
      },
    },
  });
  return "finished";
}

/** Arms idle compaction if eligible, commits `run_finished`, and enqueues post-completion hints. */
async function finishCompletedRun(
  host: RunWorkerHost,
  run: LoadedRunRow,
  conv: RunConversation,
  kind: CompletedKind,
  consumed: number,
  floorToTrigger: boolean,
  state: ActiveRun,
): Promise<ExecResult> {
  // idle compaction spec §4.2 (S4): decided before the terminal transaction, never throws
  const idleCompaction = await host.idleArm.decide(run, conv, kind);
  // decide awaited (possibly the model registry): the lease may have gone meanwhile
  if (state.abandoned) return "abandoned";
  if (state.leaseLost) return "interrupted";
  await host.finish(
    conv.id,
    run.id,
    "completed",
    consumed,
    { type: "run_finished", payload: { reason: kind, consumedUpToSeq: consumed } },
    true,
    floorToTrigger,
    idleCompaction,
  );
  host.completed(conv.org_id, conv.id, run.id, kind);
  return "finished";
}

/** Commits or records the terminal/suspended outcome returned by `AgentLoop.run`. */
async function settleLoopOutcome(
  host: RunWorkerHost,
  rawOutcome: LoopOutcome,
  run: LoadedRunRow,
  conv: RunConversation,
  ctx: {
    startConsumed: number;
    absorbed: number;
    abortedBy: string | null | undefined;
    abortDetail: RunAbortDetail | undefined;
    deadlineHit: boolean;
    state: ActiveRun;
  },
): Promise<ExecResult> {
  const { startConsumed, absorbed, abortedBy, abortDetail, deadlineHit, state } = ctx;
  // Loop stopped at the deadline and returned aborted: finish as max_duration.
  const outcome: LoopOutcome =
    rawOutcome.kind === "aborted" && abortedBy === undefined && deadlineHit
      ? { kind: "max_duration", consumedUpToSeq: absorbed }
      : rawOutcome;

  switch (outcome.kind) {
    case "interrupted":
      return "interrupted";
    case "suspended":
      // Suspension racing with a user abort still transitions to waiting first, then cancels the
      // wait as an abort while waiting (see Waits.suspend).
      state.suspended = {
        waitingFor: outcome.waitingFor,
        ...(abortedBy !== undefined && {
          abort: {
            byAccountId: abortedBy,
            ...(abortDetail !== undefined && { detail: abortDetail }),
          },
        }),
      };
      return "suspended";
    case "aborted":
      await host.finish(conv.id, run.id, "aborted", absorbed, {
        type: "run_aborted",
        payload: {
          byAccountId: abortedBy === undefined ? (outcome.byAccountId ?? null) : abortedBy,
          reason: "user",
          ...(abortDetail !== undefined && { detail: abortDetail }),
        },
      });
      return "finished";
    case "max_duration": {
      // On timeout consume only what the loop actually absorbed without flooring to trigger_seq
      // (R34): the deadline may already have passed before the first absorption (e.g. after resume),
      // leaving those messages unaddressed for post-run ensureRun to start a new run.
      const consumed = Math.max(outcome.consumedUpToSeq, startConsumed);
      return finishCompletedRun(host, run, conv, outcome.kind, consumed, false, state);
    }
    default: {
      // completed / max_steps / budget / max_output: the loop always absorbed the trigger message;
      // still floor to it.
      const consumed = Math.max(outcome.consumedUpToSeq, Number(run.trigger_seq));
      return finishCompletedRun(host, run, conv, outcome.kind, consumed, true, state);
    }
  }
}

/**
 * Executes one claimed run under the conversation lock: resolves setup, delegates compaction runs,
 * transitions queued runs to running, watches abort/deadline signals, invokes `AgentLoop.run`, and
 * commits the resulting terminal or suspended state.
 */
export async function executeRun(
  host: RunWorkerHost,
  run: LoadedRunRow,
  conv: RunConversation,
  state: ActiveRun,
): Promise<ExecResult> {
  const runId = run.id;
  const conversationId = conv.id;
  const runtime = host.config.get().runtime;
  const setup = await resolveRunSetup(host, run, conv, runtime.maxSteps);
  let agent = setup.agent;
  let startedAt = run.started_at;

  // a manual compaction run (context compaction spec §4.7): the shared compaction execution
  // instead of the agent loop, no model step, nothing absorbed
  if (run.compact) {
    return executeCompactionRun(host, run, conv, agent, setup.saved, startedAt, state);
  }
  if (run.status === "queued" || startedAt === null) {
    const started = await startQueuedRun(host, run, conv, setup, state);
    if (started.terminal) return "finished";
    agent = started.agent;
    startedAt = started.startedAt;
  }

  // the run executes (a first start, a resume, a stalled takeover): a hint to the side paths (the
  // channel outbound delivers its output to IM), after the start went through, never for a run a
  // stop ended first; a failure does not affect the run
  void host.events.emit("run.started", { conversationId, runId });
  // Deadline counts from first start (not reset when resumed on another worker), excluding waited_ms.
  // `runtime.maxRunSeconds` 0: no deadline, no timer (the run ends when the model stops or is stopped).
  const deadline = runDeadline(startedAt.getTime() + Number(run.waited_ms), runtime.maxRunSeconds);

  const ac = new AbortController();
  let abortedBy: string | null | undefined;
  let abortDetail: RunAbortDetail | undefined;
  let deadlineHit = false;
  const deadlineTimer =
    deadline === undefined
      ? undefined
      : setTimeout(
          () => {
            deadlineHit = true;
            ac.abort();
          },
          Math.max(0, deadline - Date.now()),
        );
  state.stopTimers = () => {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
  };

  let unwatch: (() => Promise<void>) | undefined;
  try {
    unwatch = await host.abort.watch(runId, (by, detail) => {
      abortedBy = by;
      abortDetail = detail;
      ac.abort();
    });

    // Read consumed_seq only after acquiring the conversation lock (no other run can advance it).
    const { consumed_seq } = await host.db
      .selectFrom("conversations")
      .select("consumed_seq")
      .where("id", "=", conversationId)
      .where("org_id", "=", conv.org_id)
      .executeTakeFirstOrThrow();
    const startConsumed = Number(consumed_seq);
    let absorbed = startConsumed;
    const recordAbsorbed = (seq: number) => {
      absorbed = Math.max(absorbed, seq);
    };
    const pendingAbsorbable = createPendingAbsorbable(
      host,
      conversationId,
      conv.kind,
      Number(run.trigger_seq),
      startConsumed,
      recordAbsorbed,
    );

    let outcome: LoopOutcome;
    try {
      const humanRoot = await isHumanRootTrigger(host, conv, run);
      // abort-any(short): both roots are controllers of this run and end with it
      outcome = await host.loop.run({
        humanRoot,
        restoreConsumed: recordAbsorbed,
        orgId: conv.org_id,
        conversationId,
        runId,
        agentId: conv.agent_id,
        triggerAccountId: run.trigger_account_id,
        source: conv.source,
        ownerAccountId: conv.account_id,
        role: setup.role,
        agent,
        agentVersion: run.agent_version,
        signal: AbortSignal.any([ac.signal, state.executionAbort.signal]),
        shutdown: state.shutdown.signal,
        sink: guardedSink(host, conversationId, runId, state),
        pendingAbsorbable,
        limits: {
          ...(setup.maxSteps !== undefined && { maxSteps: setup.maxSteps }),
          ...(deadline !== undefined && { deadline }),
        },
        // a sub-agent's conversation fires hooks like a chat, with `parent` set (spec §11)
        conversationKind: toLoopConversationKind(conv.kind),
        ...(setup.parent !== undefined && { parent: setup.parent }),
      });
    } catch (e) {
      return await handleLoopError(host, e, conversationId, runId, absorbed, state);
    } finally {
      // the execution here ended: what this process held of the run's drafts goes
      if (host.active.get(runId) === state) host.drafts.release(runId);
    }

    if (state.abandoned) return "abandoned";
    // Lease lost mid-run: write no terminal state regardless of loop outcome; requeue for lock holder.
    if (state.leaseLost) return "interrupted";
    return await settleLoopOutcome(host, outcome, run, conv, {
      startConsumed,
      absorbed,
      abortedBy,
      abortDetail,
      deadlineHit,
      state,
    });
  } finally {
    state.stopTimers();
    await unwatch?.().catch((err) => host.log.warn("abort unwatch failed", { runId, err }));
  }
}
