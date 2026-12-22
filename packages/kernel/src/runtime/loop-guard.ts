import type { EventPayload } from "../conversations/events.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import type { QuestionsService } from "../tools/questions.service.js";
import { resolveLoopSettings } from "./compaction-settings.service.js";
import type { LoopContext, WaitingFor } from "./loop.js";
import { loopConfirmation } from "./loop-confirmation.js";
import { detectLoop, fingerprintStep, type LoopFingerprint } from "./loop-detection.js";
import { assistantIdemKey, type ModelStepDeps, RunError } from "./model-call.js";

export interface LoopBoundary {
  step: number;
  consumedUpToSeq: number;
  fingerprints: LoopFingerprint[];
}

export type LoopGuard = (
  ctx: LoopContext,
  boundary: LoopBoundary,
) => Promise<LoopFingerprint[] | WaitingFor | "stop">;

// Only the previous completed tool batch is read. A checkpoint retains the last 64
// fingerprints (32 pairs), never text or tool input. Retrying prepare starts with the
// same prior window, so an interrupted boundary cannot count a step twice.
async function completedStep(
  deps: Pick<ModelStepDeps, "db" | "eventLog">,
  ctx: LoopContext,
  step: number,
) {
  const assistant = await deps.eventLog.findByIdem(
    ctx.conversationId,
    assistantIdemKey(ctx.runId, step),
  );
  if (assistant?.type !== "assistant_message") return null;
  const rows = await deps.db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", ctx.conversationId)
    .where("run_id", "=", ctx.runId)
    .where("seq", ">", String(assistant.seq))
    .where("type", "=", "tool_result")
    .orderBy("seq")
    .execute();
  return fingerprintStep(
    assistant.payload,
    rows.map((row) => row.payload as EventPayload<"tool_result">),
  );
}

export function liveLoopGuard(
  kdb: Pick<KernelDb, "db">,
  eventLog: ModelStepDeps["eventLog"],
  questions: Pick<QuestionsService, "loopDecision">,
): LoopGuard {
  return async (ctx, { step, consumedUpToSeq, fingerprints }) => {
    const db = kdb.db;
    const policy = await resolveLoopSettings(db, ctx.orgId);
    const wrappingUp = ctx.limits.maxSteps !== undefined && step >= ctx.limits.maxSteps;
    const current = policy.enabled && !wrappingUp ? await completedStep({db,eventLog}, ctx, step) : null;
    const window = current ? [...fingerprints.slice(-63), current] : [];
    const detected = current !== null && detectLoop(window, policy) !== null;
    // An existing decision wins even if detection has since been switched off.
    if (ctx.humanRoot) {
      const decision = await loopConfirmation(questions, ctx, step, detected, consumedUpToSeq);
      if (decision === "continue") return [];
      if (decision === "expired")
        throw new RunError(
          "run.loop_detected",
          "The run was repeating without progress and no one responded within 30 minutes.",
        );
      if (decision) return decision;
    }
    if (detected)
      throw new RunError(
        "run.loop_detected",
        "The run stopped because it was repeating without progress.",
      );
    return window;
  };
}
