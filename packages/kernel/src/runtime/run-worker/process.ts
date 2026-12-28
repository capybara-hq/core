import type { Job } from "bullmq";
import { agentIdOf, agentKindOf } from "../../conversations/conversation-agent.js";
import { resolveConversationOrg, resolveRunOrg } from "../../conversations/job-org.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { parseOrgSettings } from "../../orgs/settings.service.js";
import type { Lease } from "../conversation-lock.js";
import { ORG_QUOTA_LEASE_MS, orgRunLimit } from "../quota.js";
import { type ExecutionClaim, ExecutionRevoked } from "../run-execution.js";
import { type RunJobData, TERMINAL_STATUSES } from "../run-jobs.js";
import { runPrincipalAccount } from "../run-principal.js";
import { executeRun } from "./execute.js";
import { requeue } from "./helpers.js";
import type { RunWorkerHost } from "./host.js";
import {
  type ActiveRun,
  type ExecResult,
  LOCK_BUSY_DELAY_MS,
  type LoadedConversation,
  type LoadedRunRow,
  type ProcessResult,
  QUOTA_FULL_DELAY_MS,
} from "./types.js";

/** Loads the run row for the job's `(conversationId, runId)`. */
async function loadRunRow(
  db: KernelSchemaDb,
  conversationId: string,
  runId: string,
): Promise<LoadedRunRow | undefined> {
  return db
    .selectFrom("runs")
    .select([
      "id",
      "status",
      "agent_version",
      "trigger_account_id",
      "trigger_seq",
      "automation_run_id",
      "started_at",
      "waited_ms",
      "budget_run_id",
      "compact",
      "compact_origin",
      "idle_mode",
    ])
    .where("conversation_id", "=", conversationId)
    .where("id", "=", runId)
    .executeTakeFirst();
}

/** Loads the conversation and org settings for a claimed run. */
async function loadRunConversation(
  db: KernelSchemaDb,
  conversationId: string,
): Promise<LoadedConversation | undefined> {
  const found = await db
    .selectFrom("conversations")
    .innerJoin("orgs", "orgs.id", "conversations.org_id")
    .select([
      "org_id",
      "agent_id",
      "kind",
      "subagent_depth",
      "source",
      "account_id",
      "orgs.settings",
    ])
    .where("conversations.id", "=", conversationId)
    .executeTakeFirst();
  if (!found) return undefined;
  // the run makes it an agent conversation (an external one has no runs)
  return {
    id: conversationId,
    ...found,
    agent_id: agentIdOf(found),
    kind: agentKindOf(found.kind),
  };
}

/**
 * A sub-agent stopped while still queued (its parent's stop or wait timeout) ends before taking an
 * org run slot: under a full quota it would otherwise wait for a slot only to be aborted, leaving
 * its parent waiting meanwhile (final review m7).
 */
async function tryAbortQueuedSubagent(
  host: RunWorkerHost,
  run: LoadedRunRow,
  conv: LoadedConversation,
  lease: Lease,
): Promise<boolean> {
  if (conv.kind !== "subagent" || run.status !== "queued") return false;
  const stop = await host.abort.requested(run.id);
  if (stop === null) return false;
  try {
    await host.finish(conv.id, run.id, "aborted", null, {
      type: "run_aborted",
      payload: {
        byAccountId: stop.byAccountId,
        reason: "user",
        ...(stop.detail !== undefined && { detail: stop.detail }),
      },
    });
  } finally {
    await lease
      .release()
      .catch((err) => host.log.warn("conversation lock release failed", { runId: run.id, err }));
  }
  await host.dropCheckpoints(run.id);
  await host.childFinished(run.id);
  return true;
}

/** Creates, registers, and wires lease-loss / shutdown handling for an active run. */
function registerActiveRun(
  host: RunWorkerHost,
  runId: string,
  lease: Lease,
): { state: ActiveRun; settle: () => void } {
  let settle!: () => void;
  const state: ActiveRun = {
    shutdown: new AbortController(),
    executionAbort: new AbortController(),
    abandoned: false,
    leaseLost: false,
    lease,
    stopTimers: () => {},
    done: new Promise<void>((r) => {
      settle = r;
    }),
  };
  host.active.set(runId, state);
  // Runs registered after close() snapshotted active runs still stop at the next step boundary.
  if (host.closing) state.shutdown.abort();
  // Lease loss cancels the in-flight request now; PG claim fencing rejects stale writes.
  lease.onLost(() => {
    state.leaseLost = true;
    state.shutdown.abort();
    state.executionAbort.abort();
    state.quota?.abandon();
    if (host.active.get(runId) === state) host.drafts.release(runId);
  });
  return { state, settle };
}

/** Handles unexpected orchestration errors inside `withClaim`, marking the run failed if still fenced. */
async function handleOrchestrationError(
  host: RunWorkerHost,
  claim: ExecutionClaim,
  lease: Lease,
  state: ActiveRun,
  conversationId: string,
  runId: string,
  err: unknown,
): Promise<ExecResult> {
  if (state.abandoned) return "abandoned";
  if (state.leaseLost || err instanceof ExecutionRevoked) return "interrupted";
  // Orchestration error (e.g. failed event write): best-effort mark failed so the conversation does
  // not stay stuck in running.
  host.log.error("run orchestration failed", { conversationId, runId, err });
  try {
    await host.execution.withClaim(
      claim,
      () => !lease.lost && !state.abandoned,
      () =>
        host.finish(conversationId, runId, "failed", null, {
          type: "run_failed",
          payload: {
            error: { code: "run.internal", message: "The run failed unexpectedly" },
          },
        }),
    );
  } catch (failure) {
    if (failure instanceof ExecutionRevoked) return "interrupted";
    host.log.error("cannot mark run as failed", { runId, err: failure });
  }
  return "broken";
}

/** Acquires the PG execution claim and runs the agent loop + suspension under the claim fence. */
async function runUnderClaim(
  host: RunWorkerHost,
  run: LoadedRunRow,
  conv: LoadedConversation,
  lease: Lease,
  state: ActiveRun,
  accountId: string | undefined,
): Promise<"claim_missing" | ExecResult> {
  const runId = run.id;
  const conversationId = conv.id;
  const claim = await host.execution.claim(
    conversationId,
    runId,
    lease.executionId,
    () => !lease.lost && !state.abandoned,
  );
  if (claim === null) return "claim_missing";
  return host.execution
    .withClaim(
      claim,
      () => !lease.lost && !state.abandoned,
      async () => {
        const result = await executeRun(host, run, conv, state);
        if (state.suspended) {
          await host.waits.suspend(
            runId,
            conversationId,
            state.suspended.waitingFor,
            state.suspended.abort,
          );
        }
        return result;
      },
      accountId,
    )
    .catch((err: unknown) =>
      handleOrchestrationError(host, claim, lease, state, conversationId, runId, err),
    );
}

/** Releases per-run timers, quota slot, conversation lock, and active registry entry. */
async function releaseRunResources(
  host: RunWorkerHost,
  runId: string,
  lease: Lease,
  state: ActiveRun,
  entered: boolean,
  settle: () => void,
): Promise<void> {
  state.stopTimers();
  if (!state.abandoned) {
    // releasing the slot stops its renewal and leaves (a failure is logged by the lock service)
    if (entered) await state.quota?.release();
    // Do not release a lost lease (no longer owned by this execution).
    if (!state.leaseLost) {
      await lease
        .release()
        .catch((err) => host.log.warn("conversation lock release failed", { runId, err }));
    }
  }
  if (host.active.get(runId) === state) host.active.delete(runId);
  settle();
}

/** Performs post-release cleanup for a run that reached a terminal state. */
async function settleCompletedProcess(
  host: RunWorkerHost,
  runId: string,
  conv: LoadedConversation,
): Promise<ProcessResult> {
  // Terminal states are immutable. A stale execution cannot delete a running/waiting
  // successor's checkpoint, while a completed run no longer needs any checkpoint.
  const settled = await host.db
    .selectFrom("runs")
    .select("status")
    .where("id", "=", runId)
    .executeTakeFirst();
  if (!settled || !TERMINAL_STATUSES.has(settled.status)) return;
  await host.dropCheckpoints(runId);
  if (conv.kind === "subagent") await host.childFinished(runId);
  else await host.stopChildren(runId);
  return "ensure";
}

/** Processes one run job inside its resolved org scope. */
export async function processJobInOrg(
  host: RunWorkerHost,
  job: Job<RunJobData>,
  token: string | undefined,
): Promise<ProcessResult> {
  const { runId, conversationId } = job.data;
  const run = await loadRunRow(host.db, conversationId, runId);
  // Duplicate delivery for a missing or already-terminal run (e.g. previous worker crashed after
  // writing terminal state and before ensureRun): still return "ensure" so late messages are picked up.
  if (!run || TERMINAL_STATUSES.has(run.status)) {
    await host.dropCheckpoints(runId);
    // a sub-agent run whose finisher may have crashed before reporting to the parent (idempotent)
    if (run) await host.childFinished(runId);
    return "ensure";
  }
  // Run is waiting for external resolution (e.g. redelivered via stalled check after suspension):
  // do not execute; resolution or timeout enqueues the resume job.
  if (run.status === "waiting") return;
  await host.hooks?.afterRunRead?.(runId, conversationId);
  const conv = await loadRunConversation(host.db, conversationId);
  if (!conv) return;

  // Conversation lock TTL matches the job lock so a crashed worker's lock expires around when
  // BullMQ marks the job stalled.
  const lease = await host.lock.acquire(
    conversationId,
    runId,
    host.hooks?.lockTtlMs ?? host.config.get().runtime.jobLockMs,
  );
  if (!lease) return requeue(job, token, LOCK_BUSY_DELAY_MS);

  if (await tryAbortQueuedSubagent(host, run, conv, lease)) return "ensure";

  const { state, settle } = registerActiveRun(host, runId, lease);
  let entered = false;
  let delayMs: number | null = null;
  try {
    const limit = await orgRunLimit(host.settings, host.config, conv.org_id);
    const memberLimit = Math.min(
      limit,
      parseOrgSettings(conv.settings).memberRunConcurrency ??
        host.config.get().runtime.memberRunConcurrency,
    );
    // Fair scheduling also needs the persisted initiator when member run limits are off.
    // A lookup failure must fail the job before any model call can enter the service queue.
    const accountId = await runPrincipalAccount(host.db, run, conv.kind);
    const slot = await host.quota.enter(
      conv.org_id,
      `${runId}/${lease.executionId}`,
      limit,
      ORG_QUOTA_LEASE_MS,
      accountId && memberLimit > 0 ? { accountId, limit: memberLimit } : undefined,
    );
    if (slot !== undefined) state.quota = slot;
    entered = slot !== undefined;
    if (!entered) {
      delayMs = QUOTA_FULL_DELAY_MS;
    } else {
      const outcome = await runUnderClaim(host, run, conv, lease, state, accountId);
      if (outcome === "claim_missing") return "ensure";
      if (outcome === "interrupted") delayMs = 0;
    }
  } finally {
    await releaseRunResources(host, runId, lease, state, entered, settle);
  }
  if (state.abandoned) return;
  if (delayMs !== null) return requeue(job, token, delayMs);
  // Suspension was committed under the execution fence before releasing the lease. Keep its
  // checkpoint; the decision/timeout owns resumption and this job starts no follow-up run.
  if (state.suspended) return;
  return settleCompletedProcess(host, runId, conv);
}

/** Top-level entry for one run job: resolves org scope before running {@link processJobInOrg}. */
export async function processJob(
  host: RunWorkerHost,
  job: Job<RunJobData>,
  token: string | undefined,
): Promise<ProcessResult> {
  if (host.closing) return requeue(job, token, 0);
  const { runId, conversationId } = job.data;
  const orgId = await resolveRunOrg(host.db, runId, conversationId);
  if (orgId === undefined) {
    // An inconsistent delivery must not delete a different conversation's checkpoints.
    if ((await resolveRunOrg(host.db, runId)) !== undefined) return;
    await host.dropCheckpoints(runId);
    return (await resolveConversationOrg(host.db, conversationId)) !== undefined
      ? "ensure"
      : undefined;
  }
  return withOrgScope(orgId, () => processJobInOrg(host, job, token));
}
