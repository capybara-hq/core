import {
  type ContentBlock,
  type HookParentScope,
  type HookScope,
  isModelError,
  type Logger,
  type ModelRequest,
  type ModelUsage,
} from "@capybara-hq/plugin-sdk";
import type { ModelRef } from "../../../agents/definition.js";
import type { AppendEvent, EventLog } from "../../../conversations/event-log.js";
import type { KernelConfigService } from "../../../infra/config/kernel-config.service.js";
import { linkSignals } from "../../../linked-signal.js";
import { ModelBudgetRefused } from "../../../models/budget-admission.js";
import { type ModelPurposesService, PurposeAttemptError } from "../../../models/purposes.js";
import type { ConversationKindForHooks, HookRunner } from "../../../runtime/hook-calls.js";
import {
  fireObserve,
  hookDeniedAudit,
  hookDeniedEvent,
  hookScope,
} from "../../../runtime/hook-calls.js";
import { appendCounted } from "../../../runtime/model-call.js";
import type { StepLog } from "../../../runtime/step-log.js";
import { fitReviewInput } from "./bounding.js";
import {
  type ClassifierAnswer,
  classifierMessage,
  parseReviewAnswer,
  REVIEW_ASK_REASON,
  REVIEW_MAX_OUTPUT_TOKENS,
  REVIEW_PURPOSE,
  REVIEW_TRUNCATED_ASK_REASON,
  REVIEW_UNAVAILABLE_PREFIX,
  type ReviewClassifierInput,
  reviewSystemPrompt,
} from "./prompts.js";

/** A `model.request` policy hook denied the call (already recorded). */
class ReviewDenied extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** The fields the model hooks' payloads share for the classifier call. */
type ModelHookBase = HookScope & {
  purpose: typeof REVIEW_PURPOSE;
  step: number;
  attempt: number;
  provider: string;
  model: string;
};

/** The identity facts the hook payloads need (all of them: without one, no hooks fire). */
export interface ReviewHookFacts {
  accountId: string;
  agentId?: string | undefined;
  agentVersion?: number | undefined;
  conversationKind?: ConversationKindForHooks | undefined;
  parent?: HookParentScope | undefined;
}

export interface ReviewClassifierDeps {
  purposes: Pick<ModelPurposesService, "chat" | "chatLimits">;
  eventLog: Pick<EventLog, "notify">;
  stepLog: Pick<StepLog, "appendReported" | "appendCounted" | "appendAudited">;
  config: Pick<KernelConfigService, "get">;
  log: Pick<Logger, "warn">;
  /** Extension hooks (absent: none fire). */
  hooks?: HookRunner | undefined;
}

/** Who, where and how one review model call runs (the command review's and the tool review's). */
export interface ReviewModelCallArgs {
  orgId: string;
  /** The root conversation: where the person's messages are read and the usage event is written. */
  conversationId: string;
  runId: string;
  step: number;
  callId: string;
  signal: AbortSignal;
  /** A sub-agent's call: the parent run whose `subagent_tokens_used` the usage counts on. */
  parentRunId?: string | undefined;
  /** The budget window of the run tree (agent map spec §6), when known. */
  budgetRunId?: string | undefined;
  hookFacts: ReviewHookFacts;
  /** Called with the resolved target and final request just before it is sent (a test seam). */
  beforeSend?: ((target: ModelRef, request: ModelRequest) => Promise<void>) | undefined;
}

export interface RunClassifierArgs extends ReviewModelCallArgs {
  input: ReviewClassifierInput;
}

/** The texts of the outcomes one review subject (command, tool) reports when it cannot decide. */
export interface ReviewOutcomeTexts {
  /** Names the review in log lines. */
  label: string;
  /** The reason of an ask after a timeout, an error or an unparseable answer. */
  ask: string;
  /** The reason of an allow turned into an ask because the model read a cut input. */
  truncatedAsk: string;
  /** Prefixes a `model.request` policy hook's reason. */
  unavailablePrefix: string;
}

/** The command review's outcome texts. */
const COMMAND_REVIEW_OUTCOMES: ReviewOutcomeTexts = {
  label: "command review classifier",
  ask: REVIEW_ASK_REASON,
  truncatedAsk: REVIEW_TRUNCATED_ASK_REASON,
  unavailablePrefix: REVIEW_UNAVAILABLE_PREFIX,
};

const SITE_ACCESS_REVIEW_OUTCOMES: ReviewOutcomeTexts = {
  label: "site access review classifier",
  ask: "The site access review could not decide; this action needs the person's approval.",
  truncatedAsk:
    "The site access detail is too long to review in full; it needs the person's approval.",
  unavailablePrefix: "Site access review is unavailable: ",
};

const SITE_ACCESS_ANSWER_REASONS: Record<ClassifierAnswer["decision"], string> = {
  allow: "The review model allowed this site action for the current call.",
  ask: "The review model asked the person to decide on this site action.",
  deny: "The review model refused this site action.",
};

/** One prepared review model call: its prompt and message, already fitted to the model. */
export interface ReviewModelCall {
  system: string;
  message: string;
  /** The message carries a cut input: an `allow` cannot cover what the model never read. */
  truncated: boolean;
  /** The idempotency key of the call's `usage` event. */
  usageIdemKey: string;
  /** The idempotency key of a `hook_denied` event (default `hook_denied_review:<run>:<call>`). */
  hookDeniedIdemKey?: string | undefined;
  /** Provider diagnostics and free-form classifier output can echo private request detail. */
  privateInput?: true;
  /** The outcome texts (default the command review's). */
  outcomes?: ReviewOutcomeTexts | undefined;
}

const textOf = (content: readonly ContentBlock[]): string =>
  content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");

const errorCodeOf = (err: unknown): string => {
  const cause = err instanceof PurposeAttemptError ? err.cause : err;
  return isModelError(cause) ? `model.${cause.kind}` : "model.unknown";
};

function resolveClassifierAnswer(
  parsed: ClassifierAnswer | null,
  privateInput: true | undefined,
  outcomes: ReviewOutcomeTexts,
): ClassifierAnswer {
  if (!parsed) return { decision: "ask", reason: outcomes.ask };
  if (privateInput) {
    return { decision: parsed.decision, reason: SITE_ACCESS_ANSWER_REASONS[parsed.decision] };
  }
  return parsed;
}

/**
 * Runs the classifier call (see the module comment). Never throws: every failure is `ask`, and
 * `ask` is also what an answer other than an explicit `allow` / `deny` becomes.
 */
export async function runClassifier(
  deps: ReviewClassifierDeps,
  args: RunClassifierArgs,
): Promise<ClassifierAnswer> {
  const { input, ...callArgs } = args;
  const system = reviewSystemPrompt(input.tag, input.kind);
  // fit the command and messages to the model the call will use (as `chat` resolves it)
  const siteAccess = input.kind === "site-access";
  const outcomes = siteAccess ? SITE_ACCESS_REVIEW_OUTCOMES : COMMAND_REVIEW_OUTCOMES;
  const limits = await reviewModelLimits(deps, args, outcomes.label);
  if (limits === null) return { decision: "ask", reason: outcomes.ask };
  const fitted = fitReviewInput(input, system, limits);
  return callReviewModel(deps, callArgs, {
    system,
    message: classifierMessage(fitted),
    truncated: fitted.text !== input.text,
    usageIdemKey: `usage_review:${args.runId}:${args.callId}`,
    outcomes,
    ...(siteAccess && { privateInput: true }),
  });
}

/**
 * The limits of the model the `review` purpose resolves to in the org, or null when it has no
 * usable model (logged; the caller asks without sending anything).
 */
export async function reviewModelLimits(
  deps: Pick<ReviewClassifierDeps, "purposes" | "log">,
  args: Pick<ReviewModelCallArgs, "orgId" | "conversationId" | "callId">,
  label: string,
): Promise<{ contextWindow: number; maxOutputTokens: number } | null> {
  try {
    return await deps.purposes.chatLimits(args.orgId, REVIEW_PURPOSE);
  } catch (err) {
    // no usable purpose model: fail closed without sending anything
    deps.log.warn(`${label} has no usable model`, {
      conversationId: args.conversationId,
      callId: args.callId,
      err,
    });
    return null;
  }
}

/**
 * Sends one prepared review call on the `review` purpose: the `model.request` policy hook, the
 * call bounded by `sandbox.review.timeoutMs` and the run's signal, `model.response`, the `usage`
 * event (a sent call that failed billed at its estimate), and the strict parse of the answer.
 * A budget refusal denies the action with its actionable model-facing reason. A hook denial,
 * timeout, provider error or unparseable answer is `ask`, as is `allow` on a truncated message.
 */
export async function callReviewModel(
  deps: ReviewClassifierDeps,
  args: ReviewModelCallArgs,
  call: ReviewModelCall,
): Promise<ClassifierAnswer> {
  const outcomes = call.outcomes ?? COMMAND_REVIEW_OUTCOMES;
  const scope = hookScope(deps.hooks, {
    ...(args.hookFacts.conversationKind !== undefined && {
      conversationKind: args.hookFacts.conversationKind,
    }),
    orgId: args.orgId,
    accountId: args.hookFacts.accountId,
    ...(args.hookFacts.agentId !== undefined && { agentId: args.hookFacts.agentId }),
    agentVersion: args.hookFacts.agentVersion ?? 1,
    conversationId: args.conversationId,
    runId: args.runId,
    ...(args.hookFacts.parent !== undefined && { parent: args.hookFacts.parent }),
  });
  const hookBase = (target: ModelRef): ModelHookBase | null =>
    scope && {
      ...scope,
      purpose: REVIEW_PURPOSE,
      step: args.step,
      attempt: 1,
      provider: target.provider,
      model: target.model,
    };
  // the timeout is the classifier's own bound; the caller's signal (run abort) also ends it. A
  // linked signal with a cleared deadline: nothing stays on the run's signal after the review.
  const bounded = linkSignals([args.signal]);
  bounded.deadline(deps.config.get().sandbox.review.timeoutMs);
  const signal = bounded.signal;
  let sent: { provider: string; model: string; at: number } | undefined;
  let out: Awaited<ReturnType<ModelPurposesService["chat"]>>;
  try {
    out = await deps.purposes.chat(
      args.orgId,
      REVIEW_PURPOSE,
      {
        system: [{ text: call.system, cache: false }],
        messages: [{ role: "user", content: [{ type: "text", text: call.message }] }],
        tools: [],
        toolChoice: "none",
        maxOutputTokens: REVIEW_MAX_OUTPUT_TOKENS,
      },
      signal,
      {
        hooks: deps.hooks,
        scope,
        step: args.step,
        onDenied: async (verdict) => {
          const { detail: _rawDetail, ...denialFacts } = verdict;
          const denial = call.privateInput
            ? { ...denialFacts, reason: "A policy hook refused the review request." }
            : verdict;
          await recordDenial(deps, args, call, outcomes, denial);
          throw new ReviewDenied(denial.reason);
        },
        beforeSend: async (target, request) => {
          await args.beforeSend?.(target, request);
          sent = { ...target, at: Date.now() };
        },
      },
    );
  } catch (err) {
    if (err instanceof ModelBudgetRefused) {
      return { decision: "deny", reason: err.message };
    }
    observe(deps, hookBase, sent, null, err, args.signal);
    deps.log.warn(`${outcomes.label} call failed`, {
      conversationId: args.conversationId,
      callId: args.callId,
      ...(call.privateInput ? { errorCode: errorCodeOf(err) } : { err }),
    });
    // a sent call is billed: its estimated usage is logged like a successful one's
    if (err instanceof PurposeAttemptError) {
      await logUsage(deps, args, call.usageIdemKey, {
        provider: err.provider,
        model: err.model,
        usage: {
          inputTokens: err.tokens,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      });
    }
    const reason =
      err instanceof ReviewDenied ? `${outcomes.unavailablePrefix}${err.reason}` : outcomes.ask;
    return { decision: "ask", reason };
  } finally {
    bounded.dispose();
  }
  const parsed = parseReviewAnswer(textOf(out.content));
  const answer = resolveClassifierAnswer(parsed, call.privateInput, outcomes);
  const observed = call.privateInput
    ? { ...out, content: [{ type: "text" as const, text: JSON.stringify(answer) }] }
    : out;
  observe(deps, hookBase, sent, observed, null, args.signal);
  await logUsage(deps, args, call.usageIdemKey, out);
  // the model saw only the beginning of the input: its allow cannot cover the part it never read
  // (hardening spec R8); its deny or ask stands
  if (answer.decision === "allow" && call.truncated) {
    return { decision: "ask", reason: outcomes.truncatedAsk };
  }
  return answer;
}

/**
 * Appends the call's `usage` event (purpose `review`, the call's run, step and `callId`; idempotent
 * per call) and owes its `usage.report` delivery in the same transaction. A sub-agent's call also
 * counts on its parent run's `subagent_tokens_used`, in the same transaction
 * ({@link appendCounted}, as the `WebFetch` extraction does).
 */
async function logUsage(
  deps: ReviewClassifierDeps,
  args: ReviewModelCallArgs,
  idemKey: string,
  u: { provider: string; model: string; usage: ModelUsage },
): Promise<void> {
  const event: AppendEvent = {
    type: "usage",
    ...(args.runId !== "" && { runId: args.runId }),
    idemKey,
    payload: {
      step: args.step,
      provider: u.provider,
      model: u.model,
      ...u.usage,
      purpose: REVIEW_PURPOSE,
      callId: args.callId,
    },
  };
  // the helper owes the usage delivery, counts a sub-agent's tokens and notifies
  await appendCounted(
    deps,
    {
      conversationId: args.conversationId,
      ...(args.parentRunId !== undefined && {
        parentRunId: args.parentRunId,
        ...(args.budgetRunId !== undefined && { budgetRunId: args.budgetRunId }),
      }),
    },
    [event],
  );
}

/**
 * Records a `model.request` denial of the classifier call: the `hook_denied` event (the call's step
 * and `callId`) with its `hook.denied` audit row (`detail.purpose: "review"`), in one transaction.
 */
async function recordDenial(
  deps: ReviewClassifierDeps,
  args: ReviewModelCallArgs,
  call: ReviewModelCall,
  outcomes: ReviewOutcomeTexts,
  verdict: Extract<Awaited<ReturnType<HookRunner["run"]>>, { allowed: false }>,
): Promise<void> {
  const site = {
    orgId: args.orgId,
    conversationId: args.conversationId,
    runId: args.runId,
    accountId: args.hookFacts.accountId,
    ...(args.hookFacts.agentId !== undefined && { agentId: args.hookFacts.agentId }),
    idemKey: call.hookDeniedIdemKey ?? `hook_denied_review:${args.runId}:${args.callId}`,
  };
  const event = hookDeniedEvent(site, "model.request", verdict, {
    step: args.step,
    attempt: 1,
    callId: args.callId,
  });
  const entry = hookDeniedAudit(site, event.payload, verdict);
  entry.detail = { ...entry.detail, purpose: REVIEW_PURPOSE };
  deps.log.warn(`${outcomes.label} blocked by a policy hook`, {
    conversationId: args.conversationId,
    callId: args.callId,
    plugin: verdict.plugin,
    cause: verdict.cause,
  });
  const written = await deps.stepLog.appendAudited(args.conversationId, [event], entry);
  if (written.length > 0) {
    await deps.eventLog.notify(args.conversationId, Math.max(...written.map((e) => e.seq)));
  }
}

/** `model.response` for a sent classifier call (observe only, not awaited). */
function observe(
  deps: ReviewClassifierDeps,
  hookBase: (target: ModelRef) => ModelHookBase | null,
  sent: { provider: string; model: string; at: number } | undefined,
  out: Awaited<ReturnType<ModelPurposesService["chat"]>> | null,
  err: unknown,
  signal: AbortSignal,
): void {
  const base = sent && hookBase(sent);
  if (!base || !deps.hooks) return;
  fireObserve(
    deps.hooks,
    "model.response",
    {
      ...base,
      outcome: out ? "ok" : "failed",
      content: out?.content ?? [],
      stopReason: out?.stopReason ?? null,
      usage: out?.usage ?? null,
      latencyMs: Date.now() - (sent?.at ?? Date.now()),
      ...(out === null && { errorCode: errorCodeOf(err) }),
    },
    signal,
    deps.log,
  );
}
