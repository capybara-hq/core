import { DelayedError, type Job } from "bullmq";
import type { AgentConversationKind } from "../../conversations/conversation-agent.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { requeueNow } from "../../infra/queue/requeue.js";
import type { RunJobData } from "../run-jobs.js";
import type { RunWorkerHost } from "./host.js";
import { ENSURE_RETRY_DELAYS_MS } from "./types.js";

/**
 * The job goes back to its queue without using up an attempt: at once for no delay (straight to
 * waiting, never the delayed set "due now", which runs only once a worker promotes it), else
 * after `delayMs`.
 */
export async function requeue(
  job: Job<RunJobData>,
  token: string | undefined,
  delayMs: number,
): Promise<never> {
  if (delayMs <= 0) return requeueNow(job, token);
  await job.moveToDelayed(Date.now() + delayMs, token);
  throw new DelayedError();
}

/** An account's display name ("" when it is gone). */
export async function accountName(db: KernelSchemaDb, accountId: string): Promise<string> {
  const row = await db
    .selectFrom("accounts")
    .select("display_name")
    .where("id", "=", accountId)
    .executeTakeFirst();
  return row?.display_name ?? "";
}

/** Maps a conversation kind to the loop's conversation kind (sub-agents fire hooks like chat, with `parent` set). */
export function toLoopConversationKind(kind: AgentConversationKind): "chat" | "eval" | "subagent" {
  if (kind === "eval") return "eval";
  if (kind === "subagent") return "subagent";
  return "chat";
}

/** Waits `ms` milliseconds, returning immediately once shutdown starts. */
export function retryDelay(signal: AbortSignal, ms: number): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    t.unref();
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Post-run `ensureRun` with backoff retries ({@link ENSURE_RETRY_DELAYS_MS}). Once shutdown starts,
 * backoff delays return immediately so remaining attempts run within `close()`'s budget. Never throws.
 */
export async function ensureAfterRunOp(
  host: RunWorkerHost,
  conversationId: string,
  runId: string,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await host.hooks?.beforeEnsureRun?.(conversationId, attempt);
      await host.queue.ensureRun(conversationId);
      return;
    } catch (err) {
      const delay = ENSURE_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        host.log.error("ensureRun after run failed; giving up", {
          conversationId,
          runId,
          attempts: attempt + 1,
          err,
        });
        return;
      }
      host.log.warn("ensureRun after run failed; retrying", {
        conversationId,
        runId,
        attempt,
        err,
      });
      await retryDelay(host.closingSignal, delay);
    }
  }
}

/**
 * After any terminal commit of a run that is not a sub-agent's (sub-agents spec §12): stops its
 * active fork invocation child on its behalf (no account); background `Agent` children keep
 * running (agent map spec §5.4), unless a person stopped the run: then the sub-agents of its
 * windows stop too, also one it dispatched after the stop read the tree (agent map spec §6,
 * changed in acceptance 2026-11-13). The terminal transaction owed the same stops
 * (`stop-tree`), the backstop when this call never happens.
 */
export async function stopChildrenOp(host: RunWorkerHost, runId: string): Promise<void> {
  try {
    await host.waits.stopChildren(runId, null);
  } catch (err) {
    host.log.error("cannot stop the sub-agents of a finished run", { runId, err });
  }
  try {
    await host.waits.stopDescendantsOfStopped(runId);
  } catch (err) {
    host.log.error("cannot stop the sub-agents of a stopped run", { runId, err });
  }
}

/**
 * After a sub-agent run's terminal state committed (sub-agents spec §7.3): reports it to the
 * parent. Called with any run id whose conversation may be a child; runs that were not
 * dispatched are ignored. Errors are logged: the terminal transaction owed the same delivery
 * (`deliver-to-parent`) and stop (`stop-tree`), which repair a missed call.
 */
export async function childFinishedOp(host: RunWorkerHost, runId: string): Promise<void> {
  try {
    await host.waits.childFinished(runId);
  } catch (err) {
    host.log.error("cannot report finished sub-agent run to its parent", { runId, err });
  }
  // a sub-agent a person stopped stops its descendants too, also one it dispatched after the
  // tree stop read the tree (agent map spec §6); any other end leaves them running
  try {
    await host.waits.stopDescendantsOfStopped(runId);
  } catch (err) {
    host.log.error("cannot stop the descendants of a stopped sub-agent", { runId, err });
  }
}

/** Deletes a terminal run's checkpoint thread and logs cleanup failures. */
export async function dropCheckpointsOp(host: RunWorkerHost, runId: string): Promise<void> {
  await host.checkpoints
    .deleteThread(runId)
    .catch((err) => host.log.warn("checkpoint delete failed", { runId, err }));
}

/**
 * A final BullMQ failure settles the run and revokes its PG claim. Never release a Redis
 * acquisition by run id: another execution of that same run may now own it. The abandoned
 * acquisition expires; terminal follow-up consumes the trigger and clears its checkpoints.
 */
export async function onJobFailedOp(
  host: RunWorkerHost,
  data: RunJobData,
  err: Error,
): Promise<void> {
  const { runId, conversationId } = data;
  const stalled = /stalled/i.test(err.message);
  // Never release by run id: a newer acquisition may own the same run. The terminal
  // transaction revokes the persisted claim; the acquisition itself expires or releases.
  // If the run is already waiting (the job failed after suspension), human decision or timeout
  // owns resumption, so leave it waiting.
  const cur = await host.db
    .selectFrom("runs")
    .select("status")
    .where("id", "=", runId)
    .executeTakeFirst();
  if (cur?.status === "waiting") {
    host.log.warn("run job failed after the run was suspended; leaving it waiting", { runId });
    return;
  }
  await host.finish(
    conversationId,
    runId,
    "failed",
    null,
    {
      type: "run_failed",
      payload: {
        error: stalled
          ? {
              code: "run.stalled",
              message: "The run was interrupted too many times and will not continue",
            }
          : { code: "run.internal", message: "The run failed unexpectedly" },
      },
    },
    false,
  );
  await host.dropCheckpoints(runId);
  // the kind is not loaded here: both are no-ops for the other kind
  await host.childFinished(runId);
  await host.stopChildren(runId);
  await host.ensureAfterRun(conversationId, runId);
}
