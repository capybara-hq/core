import { randomUUID } from "node:crypto";
import { ApiError } from "../../errors.js";
import { runDeadline, tightestLimit } from "../../runtime/limits.js";
import type { LoopOutcome } from "../../runtime/loop.js";
import { RunError } from "../../runtime/model-call.js";
import { recordedSkillForks } from "../../runtime/subagents/skill-fork.js";
import type { DriftReason } from "../reconstruct.js";
import {
  recordedPermissionContext,
  recordedRunPermissionDrift,
} from "../recorded-permission-context.js";
import { RecordedToolPipeline, recordedCalls } from "../recorded-tools.js";
import type { CaseSnapshot } from "../snapshot.js";
import type { ResolvedCandidate } from "../step-replay.js";
import { createPendingAbsorbable, readAll, summarize } from "./helpers.js";
import { createReplayGuards, wrapReplayMedia, wrapReplayRegistry } from "./metering.js";
import { prepareReplay } from "./seeder.js";
import type { RunReplayDeps, RunReplayResult, StopDetail } from "./types.js";

async function finishFailedReplay(
  d: Pick<RunReplayDeps, "runFinish" | "log">,
  conversationId: string,
  runId: string,
  error: unknown,
): Promise<void> {
  const err =
    error instanceof RunError ? error : new RunError("run.internal", "The run failed unexpectedly");
  await d.runFinish
    .finish({
      conversationId,
      runId,
      status: "failed",
      consumed: null,
      event: {
        type: "run_failed",
        payload: {
          error: {
            code: err.code,
            message: err.message,
            ...(err.budgetDetail && { budget: err.budgetDetail }),
          },
        },
      },
    })
    .catch((x) => d.log.warn("cannot finish eval replay run", { runId, err: x }));
}

async function finishCompletedReplay(
  d: Pick<RunReplayDeps, "runFinish">,
  conversationId: string,
  runId: string,
  outcome: LoopOutcome,
  stopped: StopDetail | undefined,
  trigger: number,
  fedSeqs: IterableIterator<number>,
): Promise<void> {
  const finalConsumed = Math.max(0, ...fedSeqs, trigger);
  const finishReason =
    outcome.kind === "max_steps" || outcome.kind === "max_duration" || outcome.kind === "max_output"
      ? outcome.kind
      : "completed";
  await d.runFinish.finish({
    conversationId,
    runId,
    status: outcome.kind === "aborted" ? "aborted" : "completed",
    consumed: finalConsumed,
    event:
      outcome.kind === "aborted"
        ? {
            type: "run_aborted",
            payload: {
              byAccountId: null,
              reason: "eval_stopped",
              ...(stopped !== undefined && { detail: stopped }),
            },
          }
        : {
            type: "run_finished",
            payload: {
              reason: finishReason,
              consumedUpToSeq:
                "consumedUpToSeq" in outcome ? Math.max(outcome.consumedUpToSeq, trigger) : trigger,
            },
          },
  });
}

function buildDriftFlags(permissionDrift: readonly DriftReason[]) {
  return {
    ...(permissionDrift.includes("permission_profile_changed") && {
      permissionContextDrift: true as const,
    }),
    ...(permissionDrift.includes("device_sandbox_changed") && {
      deviceSandboxDrift: true as const,
    }),
    ...(permissionDrift.includes("device_rules_changed") && {
      deviceRulesDrift: true as const,
    }),
  };
}

/**
 * Full-run replay (D2 / C6): runs the same `LangGraphLoop` inside a hidden `kind = 'eval'`
 * conversation with `RecordedToolPipeline` (replaying recorded tool results without executing
 * real tools, sandboxes, connectors, or approvals).
 */
export async function replayRun(
  d: RunReplayDeps,
  s: CaseSnapshot,
  candidate: ResolvedCandidate,
  evalRunId: string,
  signal: AbortSignal,
): Promise<RunReplayResult> {
  const { db, eventLog } = d;
  const start = s.events.find((e) => e.runId === s.runId && e.type === "run_started");
  if (!start) {
    throw new ApiError("eval.call_not_found", "The snapshot does not contain the run's start");
  }
  const run = await db
    .selectFrom("eval_runs")
    .select("created_by")
    .where("id", "=", evalRunId)
    .where("org_id", "=", s.orgId)
    .executeTakeFirstOrThrow();
  const accountId = run.created_by;
  if (accountId === null) {
    throw new ApiError("forbidden", "Replay requires an existing evaluation run creator");
  }

  const conversationId = randomUUID();
  const runId = randomUUID();
  const prepared = prepareReplay(s, start, candidate, {
    evalRunId,
    accountId,
    conversationId,
    runId,
  });

  // Recorded permission context (spec B4) and recorded tool results are validated before seeding
  // so an invalid recording fails as `eval.snapshot_invalid` without creating an eval conversation
  const permissionDrift = recordedRunPermissionDrift(s);
  const permissionContext = recordedPermissionContext(s, eventLog, { conversationId, runId });
  const recordings = recordedCalls(s);

  await d.seeder.seed(prepared.seed, d.onSeeded);
  await d.hooks?.afterRunSeeded?.(evalRunId, conversationId);

  const guards = createReplayGuards(d, evalRunId, signal);
  const registry = wrapReplayRegistry(d.registry, s.orgId, guards.meter);
  const media = wrapReplayMedia(d.media, s.orgId, s.conversationId);
  const pipeline = new RecordedToolPipeline({
    eventLog,
    recordings,
    // Errors propagate directly so loop failure is treated as a retryable crash
    beforeStep: async () => {
      if (await guards.allowed()) return "continue";
      guards.stopper.abort();
      return "stop";
    },
  });

  const { pendingAbsorbable, fedSeqs } = createPendingAbsorbable(
    s,
    eventLog,
    conversationId,
    runId,
    prepared.seed.runStartedSeq,
  );

  const runtime = d.config.get().runtime;
  // 0 in config or logged child limit means no limit
  const maxSteps = tightestLimit(prepared.subagent?.maxSteps, runtime.maxSteps);
  // `runtime.maxRunSeconds` 0: no deadline and no timer
  const deadline = runDeadline(Date.now(), runtime.maxRunSeconds);
  let deadlineHit = false;
  const timer =
    deadline === undefined
      ? undefined
      : setTimeout(
          () => {
            deadlineHit = true;
            guards.stopper.abort();
          },
          Math.max(0, deadline - Date.now()),
        );
  timer?.unref();

  // A fork invocation's report is the recorded one: a replay never dispatches a sub-agent (A5)
  const skillForks = recordedSkillForks(
    eventLog,
    s.events.filter((e) => e.runId === s.runId),
  );
  const loop = d.loop({
    toolPipeline: pipeline,
    registry,
    skillForks,
    ...(media && { media }),
    ...(permissionContext !== undefined && { permissionContext }),
  });

  // A replay never executes a tool, so the role only completes the context
  const membership = await db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", s.orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();

  let outcome: LoopOutcome;
  try {
    outcome = await loop.run({
      orgId: s.orgId,
      conversationId,
      runId,
      agentId: s.agentId,
      triggerAccountId: accountId,
      // The seeded conversation's source (the original's): its tools match the original's
      source: prepared.source,
      ownerAccountId: accountId,
      role: membership?.role ?? "guest",
      agent: prepared.agent,
      agentVersion: candidate.agentVersion,
      signal: guards.loopSignal,
      shutdown: new AbortController().signal,
      sink: () => {},
      pendingAbsorbable,
      limits: {
        ...(maxSteps !== undefined && { maxSteps }),
        ...(deadline !== undefined && { deadline }),
      },
      // Replays never fire plugin hooks (the loop deps omit them too, P-18)
      conversationKind: "eval",
      // A child case offers a sub-agent's message tools, as its recorded requests did (a fork
      // invocation's child, whose run a task with the invocation record started, has none)
      ...(prepared.subagent !== undefined && !prepared.forkRun && { subagent: true }),
    });
  } catch (e) {
    await finishFailedReplay(d, conversationId, runId, e);
    await guards.settleCharges();
    throw guards.getCrash() ?? e;
  } finally {
    clearTimeout(timer);
    await d.checkpoints
      ?.deleteThread(runId)
      .catch((err) => d.log.warn("eval replay checkpoint delete failed", { runId, err }));
  }

  await guards.settleCharges();
  const crash = guards.getCrash();
  if (crash !== undefined) throw crash;
  if (
    outcome.kind === "aborted" &&
    deadlineHit &&
    !signal.aborted &&
    guards.getStopped() === undefined
  ) {
    outcome = { kind: "max_duration", consumedUpToSeq: 0 };
  }
  if (outcome.kind === "aborted" && guards.getStopped() === undefined && signal.aborted) {
    guards.setStopped("shutdown");
  }

  await finishCompletedReplay(
    d,
    conversationId,
    runId,
    outcome,
    guards.getStopped(),
    prepared.seed.trigger,
    fedSeqs(),
  );
  await guards.settleCharges();

  const summary = summarize(await readAll(eventLog, conversationId), runId);
  return {
    conversationId,
    outcome: outcome.kind,
    ...summary,
    unmatched: pipeline.unmatched(),
    ...buildDriftFlags(permissionDrift),
  };
}
