import { sql } from "kysely";
import type { EventPayload } from "../conversations/events.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import type { QuestionsService } from "../tools/questions.service.js";
import { resolveLoopSettings } from "./compaction-settings.service.js";
import type { LoopContext, WaitingFor } from "./loop.js";
import { checkSummary } from "./loop-check.js";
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

/** Compare archived content without fetching large outputs or attachment bytes into the worker. */
async function resultIdentities(
  db: KernelSchemaDb,
  ctx: LoopContext,
  results: EventPayload<"tool_result">[],
) {
  const ids = new Map<string, string>();
  const outputs = results.flatMap((r) => (r.outputId ? [r.outputId] : []));
  if (outputs.length) {
    const rows = await db
      .selectFrom("tool_outputs")
      .select(["id", sql<string>`encode(sha256(convert_to(content,'UTF8')), 'hex')`.as("digest")])
      .where("org_id", "=", ctx.orgId)
      .where("conversation_id", "=", ctx.conversationId)
      .where("id", "in", outputs)
      .execute();
    for (const row of rows) ids.set(row.id, row.digest);
  }
  const images = results.flatMap((r) => r.media?.map((m) => m.attachmentId) ?? []);
  if (images.length) {
    const rows = await db
      .selectFrom("attachments")
      .select(["id", "etag"])
      .where("org_id", "=", ctx.orgId)
      .where("conversation_id", "=", ctx.conversationId)
      .where("id", "in", images)
      .execute();
    for (const row of rows) if (row.etag) ids.set(row.id, row.etag);
  }
  return ids;
}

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
    .where("org_id", "=", ctx.orgId)
    .where("conversation_id", "=", ctx.conversationId)
    .where("run_id", "=", ctx.runId)
    .where("seq", ">", String(assistant.seq))
    .where("type", "=", "tool_result")
    .orderBy("seq")
    .execute();
  const results = rows.map((row) => row.payload as EventPayload<"tool_result">);
  // The tools node has already returned done. An id reused across steps can hit a
  // prior result in the pipeline and leave the new batch unpaired. Never redispatch.
  if (assistant.payload.content.filter((b) => b.type === "tool_call").length !== results.length)
    throw new RunError(
      "run.provider_error",
      "The model returned duplicate or unmatched tool call identifiers.",
    );
  return fingerprintStep(assistant.payload, results, await resultIdentities(deps.db, ctx, results));
}

async function confirmHumanRoot(
  questions: Pick<QuestionsService, "loopDecision">,
  ctx: LoopContext,
  step: number,
  detected: boolean,
  consumedUpToSeq: number,
): Promise<LoopFingerprint[] | WaitingFor | "stop" | undefined> {
  if (!ctx.humanRoot) return undefined;
  const decision = await loopConfirmation(questions, ctx, step, detected, consumedUpToSeq);
  if (decision === "continue") return [];
  if (decision === "expired")
    throw new RunError(
      "run.loop_detected",
      "The run was repeating without progress and no one responded within 30 minutes.",
    );
  return decision ?? undefined;
}

async function runSideModelCheck(
  questions: Pick<QuestionsService, "loopDecision">,
  classify: (ctx: LoopContext, step: number, summary: string) => Promise<boolean>,
  ctx: LoopContext,
  step: number,
  consumedUpToSeq: number,
  window: LoopFingerprint[],
  current: LoopFingerprint,
  noProgressSteps: number,
): Promise<LoopFingerprint[] | WaitingFor | "stop"> {
  const summary = checkSummary(window, noProgressSteps);
  if (summary === null) return window;
  const stuck = await classify(ctx, step, summary);
  current.checked = true;
  if (!stuck || ctx.signal.aborted || ctx.shutdown.aborted) return window;
  if (ctx.humanRoot) {
    const decision = await loopConfirmation(questions, ctx, step, true, consumedUpToSeq);
    if (decision === "continue") return [];
    if (decision && decision !== "expired") return decision;
  }
  throw new RunError(
    "run.loop_detected",
    "The run stopped because it was repeating without progress.",
  );
}

export function liveLoopGuard(
  kdb: Pick<KernelDb, "db">,
  eventLog: ModelStepDeps["eventLog"],
  questions: Pick<QuestionsService, "loopDecision">,
  classify: (ctx: LoopContext, step: number, summary: string) => Promise<boolean>,
): LoopGuard {
  return async (ctx, { step, consumedUpToSeq, fingerprints }) => {
    const db = kdb.db;
    const policy = await resolveLoopSettings(db, ctx.orgId);
    const wrappingUp = ctx.limits.maxSteps !== undefined && step >= ctx.limits.maxSteps;
    const current =
      policy.enabled && !wrappingUp ? await completedStep({ db, eventLog }, ctx, step) : null;
    const window = current ? [...fingerprints.slice(-63), current] : [];
    const detected = current !== null && detectLoop(window, policy) !== null;
    // An existing decision wins even if detection has since been switched off.
    const confirmed = await confirmHumanRoot(questions, ctx, step, detected, consumedUpToSeq);
    if (confirmed !== undefined) return confirmed;
    if (!detected && current && policy.sideModelEnabled) {
      return runSideModelCheck(
        questions,
        classify,
        ctx,
        step,
        consumedUpToSeq,
        window,
        current,
        policy.noProgressSteps,
      );
    }
    if (detected)
      throw new RunError(
        "run.loop_detected",
        "The run stopped because it was repeating without progress.",
      );
    return window;
  };
}
