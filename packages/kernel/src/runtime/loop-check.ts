import type { ModelUsage } from "@capybara-hq/plugin-sdk";
import type { AppendEvent, EventLog } from "../conversations/event-log.js";
import type { EventPayload } from "../conversations/events.js";
import { linkSignals } from "../linked-signal.js";
import { type ModelPurposesService, PurposeAttemptError } from "../models/purposes.js";
import {
  fireObserve,
  type HookDenial,
  hookDeniedAudit,
  hookDeniedEvent,
  hookScope,
} from "./hook-calls.js";
import type { LoopContext } from "./loop.js";
import type { LoopFingerprint } from "./loop-detection.js";
import { appendCounted, type ModelStepDeps } from "./model-call.js";
import { ExecutionRevoked } from "./run-execution.js";

type Outcome = Extract<EventPayload<"loop_check">, { phase: "result" }>["outcome"];
type CheckDeps = Pick<ModelStepDeps, "stepLog" | "hooks" | "log"> & {
  eventLog: Pick<EventLog, "findByIdem" | "append" | "notify">;
  purposes: Pick<ModelPurposesService, "chat">;
};
type Reply = Awaited<ReturnType<ModelPurposesService["chat"]>>;

const SYSTEM =
  "Identify whether an agent is stuck repeating steps without progress. Each row gives window-local equality labels for a batch of calls, successes, failures and assistant text. Zero means absent. A success label includes the action and its result. Return only STUCK if confident, otherwise PROGRESS.";

/** Numbers are assigned afresh in each window. No digests, tool names, ids or text leave the kernel. */
export function checkSummary(window: readonly LoopFingerprint[], count: number): string | null {
  if (count < 2 || count > 32 || window.length < count) return null;
  const recent = window.slice(-count);
  if (recent.some((s) => s.checked)) return null;
  // A fresh successful action or result anywhere in this interval buys a full
  // interval of progress. Repeated failures alone can also warrant a check.
  const previous = new Set(window.slice(0, -count).map((s) => s.success));
  if (recent.some((s) => s.success !== null && !previous.has(s.success))) return null;
  const labels = new Map<string, number>();
  function label(v: string | null) {
    if (v === null) return 0;
    if (!labels.has(v)) labels.set(v, labels.size + 1);
    return labels.get(v);
  }
  return JSON.stringify(
    recent.map((s) => [label(s.calls), label(s.success), label(s.error), label(s.text)]),
  );
}

function classify(reply: Reply): Outcome {
  const [block] = reply.content;
  if (reply.stopReason !== "end_turn" || reply.content.length !== 1 || block?.type !== "text")
    return "invalid";
  const text = block.text.trim();
  if (text === "STUCK") return "stuck";
  if (text === "PROGRESS") return "progress";
  return "invalid";
}

async function recordLoopCheckDenial(
  deps: CheckDeps,
  ctx: LoopContext,
  step: number,
  resultKey: string,
  denial: HookDenial,
  resultEvent: AppendEvent,
): Promise<void> {
  // This denial belongs to the optional call only. A main-step hook_denied
  // event would incorrectly block the next main request after recovery.
  const site = {
    orgId: ctx.orgId,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    accountId: ctx.triggerAccountId,
    agentId: ctx.agentId,
    idemKey: resultKey,
  };
  const entry = hookDeniedAudit(
    site,
    hookDeniedEvent(site, "model.request", denial, { step, attempt: 1 }).payload,
    denial,
  );
  entry.detail = { ...entry.detail, purpose: "loop_check" };
  const written = await deps.stepLog.appendAudited(ctx.conversationId, [resultEvent], entry);
  if (written[0]) await deps.eventLog.notify(ctx.conversationId, written[0].seq);
}

function appendLoopCheckBill(
  deps: CheckDeps,
  ctx: LoopContext,
  scope: ReturnType<typeof hookScope>,
  step: number,
  key: string,
  bill: { provider: string; model: string; usage: ModelUsage },
  reply: Reply | undefined,
  sentAt: number,
  events: AppendEvent[],
): void {
  const { provider, model, usage } = bill;
  events.push({
    type: "usage",
    runId: ctx.runId,
    idemKey: `${key}:usage`,
    payload: { step, provider, model, ...usage, purpose: "loop_check" },
  });
  if (scope && deps.hooks && !ctx.signal.aborted)
    fireObserve(
      deps.hooks,
      "model.response",
      {
        ...scope,
        provider,
        model,
        purpose: "loop_check",
        step,
        attempt: 1,
        outcome: reply ? "ok" : "failed",
        content: reply?.content ?? [],
        stopReason: reply?.stopReason ?? null,
        usage: reply?.usage ?? null,
        latencyMs: Date.now() - sentAt,
        ...(!reply && { errorCode: "model.unknown" }),
      },
      ctx.signal,
      deps.log,
    );
}

/** A dispatch without a result is ambiguous after a crash. Never send it again. */
export async function checkProgress(
  deps: CheckDeps,
  ctx: LoopContext,
  step: number,
  summary: string,
): Promise<boolean> {
  const { runId, conversationId, orgId } = ctx;
  const key = `loop_check:${runId}:${step}`;
  const resultKey = `${key}:result`;
  const prior = await deps.eventLog.findByIdem(conversationId, resultKey);
  if (prior?.type === "loop_check" && prior.payload.phase === "result")
    return prior.payload.outcome === "stuck";
  const result = (outcome: Outcome): AppendEvent => ({
    type: "loop_check",
    runId,
    idemKey: resultKey,
    payload: { step, phase: "result", outcome },
  });
  if (await deps.eventLog.findByIdem(conversationId, key)) {
    await deps.eventLog.append(conversationId, [result("unknown")]);
    return false;
  }
  const scope = hookScope(deps.hooks, { ...ctx, accountId: ctx.triggerAccountId });
  const bounded = linkSignals([ctx.signal, ctx.shutdown]);
  bounded.deadline(10000);
  let reply: Reply | undefined;
  let bill: { provider: string; model: string; usage: ModelUsage } | undefined;
  let denial: HookDenial | undefined;
  let outcome: Outcome = "unavailable";
  let sentAt = 0;
  let writingIntent = false;
  try {
    reply = await deps.purposes.chat(
      orgId,
      "loop_check",
      {
        purpose: "loop_check",
        system: [{ text: SYSTEM, cache: false }],
        messages: [{ role: "user", content: [{ type: "text", text: summary }] }],
        tools: [],
        toolChoice: "none",
        maxOutputTokens: 16,
      },
      bounded.signal,
      {
        hooks: deps.hooks,
        scope,
        step,
        onDenied: async (verdict) => {
          denial = verdict;
        },
        beforeSend: async (target, request) => {
          writingIntent = true;
          await deps.eventLog.append(conversationId, [
            {
              type: "loop_check",
              runId,
              idemKey: key,
              payload: {
                phase: "dispatch",
                step,
                provider: target.provider,
                model: target.model,
                system: SYSTEM,
                summary,
                params: request.params ?? {},
                maxOutputTokens: request.maxOutputTokens,
              },
            },
          ]);
          writingIntent = false;
          // Cancellation while the intent committed means the stream never opened.
          // Throw here, outside the transport's estimated-usage failure path.
          bounded.signal.throwIfAborted();
          sentAt = Date.now();
        },
      },
    );
    bill = reply;
    outcome = classify(reply);
  } catch (error) {
    if (writingIntent || error instanceof ExecutionRevoked) throw error;
    if (error instanceof PurposeAttemptError) {
      if (error.cause instanceof ExecutionRevoked) throw error.cause;
      bill = error;
      outcome = "failed";
    } else if (denial) outcome = "denied";
  } finally {
    bounded.dispose();
  }
  if (denial) {
    await recordLoopCheckDenial(deps, ctx, step, resultKey, denial, result("denied"));
    return false;
  }
  const events = [result(outcome)];
  if (bill) {
    appendLoopCheckBill(deps, ctx, scope, step, key, bill, reply, sentAt, events);
  }
  await appendCounted(
    deps,
    {
      conversationId,
      parentRunId: bill ? ctx.parent?.runId : undefined,
      budgetRunId: ctx.parent?.budgetRunId,
    },
    events,
  );
  return outcome === "stuck";
}
