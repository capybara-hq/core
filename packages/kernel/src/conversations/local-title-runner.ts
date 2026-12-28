import {
  isModelError,
  type LocalTitleHookScope,
  type Logger,
  type ModelUsage,
} from "@capybara-hq/plugin-sdk";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { currentStore, type TransactionHost } from "../infra/database/transaction-host.js";
import { linkSignals } from "../linked-signal.js";
import { type ModelPurposesService, PurposeAttemptError } from "../models/purposes.js";
import {
  type AuditEntry,
  fireObserve,
  type HookDenial,
  type HookRunner,
  hookDeniedAudit,
  hookDeniedEvent,
} from "../runtime/hook-calls.js";
import type { PurposeChatResult } from "../runtime/model-request-policy.js";
import type { ConversationAccess } from "./access.js";
import type { EventLog } from "./event-log.js";
import type { ConversationEvent } from "./events.js";
import {
  claimLocalTitle,
  type LocalTitleClaim,
  type LocalTitleKey,
  recheckLocalTitleClaim,
} from "./external/service/title-claim.js";
import {
  cleanTitle,
  TITLE_MAX_OUTPUT_TOKENS,
  TITLE_PARAM_DEFAULTS,
  TITLE_PROMPT,
  TITLE_TIMEOUT_MS,
  titleExcerpt,
} from "./title-format.js";

interface BilledCall {
  provider: string;
  model: string;
  usage: ModelUsage;
}

export interface LocalTitleDeps {
  db: KernelDb;
  txHost: Pick<TransactionHost, "run">;
  eventLog: Pick<EventLog, "readAfter" | "notify" | "publishChanged">;
  access: Pick<ConversationAccess, "isAccessible">;
  purposes: Pick<ModelPurposesService, "chat">;
  hooks: HookRunner | undefined;
  signal?: AbortSignal;
  log?: Pick<Logger, "warn">;
  writes: {
    writeLocalTitle(
      claim: LocalTitleClaim,
      cost: BilledCall,
      title: string | null,
    ): Promise<{ written: boolean; usage: ConversationEvent | undefined }>;
    auditDenied(entry: AuditEntry): Promise<void>;
  };
}

/** Target availability may run extension code. Check the live grants again after it returns. */
async function canDisclose(
  d: LocalTitleDeps,
  claim: LocalTitleClaim,
  scope: Readonly<LocalTitleHookScope>,
  signal: AbortSignal,
): Promise<boolean> {
  const { orgId, accountId, conversationId } = claim;
  if (
    currentStore() ||
    signal.aborted ||
    scope.orgId !== orgId ||
    scope.accountId !== accountId ||
    scope.conversationId !== conversationId
  )
    return false;
  if (!(await d.access.isAccessible(orgId, conversationId, accountId))) return false;
  return !signal.aborted && (await recheckLocalTitleClaim(d.db, claim)) && !signal.aborted;
}

async function auditDenial(d: LocalTitleDeps, scope: LocalTitleHookScope, verdict: HookDenial) {
  const { orgId, accountId, conversationId } = scope;
  const site = { orgId, accountId, conversationId, runId: "", idemKey: "" };
  // A policy may quote private excerpts in either its reason or its diagnostic.
  const { detail: _detail, ...rest } = verdict;
  const safe = { ...rest, reason: "Local title request denied by policy" };
  const entry = hookDeniedAudit(
    site,
    hookDeniedEvent(site, "model.request", safe, { step: 0, attempt: 1 }).payload,
    safe,
  );
  entry.detail = { ...entry.detail, purpose: "title", conversationKind: "local" };
  try {
    await d.writes.auditDenied(entry);
  } catch {
    d.log?.warn("Local title policy audit failed");
    throw new Error("Local title policy audit failed");
  }
  d.log?.warn("Local title request denied by policy");
  throw new Error("Local title request denied by policy");
}

/** Only a result or PurposeAttemptError proves dispatch. beforeSend precedes the last access check. */
function observe(
  d: LocalTitleDeps,
  hooks: HookRunner,
  scope: LocalTitleHookScope,
  startedAt: number,
  result: PurposeChatResult | PurposeAttemptError,
) {
  const warn = () => d.log?.warn("Local title response observer failed");
  try {
    const response =
      result instanceof PurposeAttemptError
        ? {
            outcome: "failed" as const,
            content: [],
            stopReason: null,
            usage: null,
            errorCode: isModelError(result.cause) ? `model.${result.cause.kind}` : "model.unknown",
          }
        : {
            outcome: "ok" as const,
            content: structuredClone(result.content),
            stopReason: result.stopReason,
            usage: { ...result.usage },
          };
    fireObserve(
      hooks,
      "model.response",
      {
        ...scope,
        purpose: "title",
        step: 0 as const,
        attempt: 1 as const,
        provider: result.provider,
        model: result.model,
        latencyMs: Math.max(0, Date.now() - startedAt),
        ...response,
      },
      d.signal ?? new AbortController().signal,
      { warn },
    );
  } catch {
    // A broken observer must never prevent settlement of an already billed attempt.
    warn();
  }
}

async function proposal(
  d: LocalTitleDeps,
  claim: LocalTitleClaim,
  scope: LocalTitleHookScope,
  signal: AbortSignal,
  result: PurposeChatResult | PurposeAttemptError,
): Promise<string | null> {
  if (result instanceof PurposeAttemptError || result.stopReason !== "end_turn") return null;
  try {
    const title = cleanTitle(
      result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
    );
    if (!title || !(await canDisclose(d, claim, scope, signal))) return null;
    return title;
  } catch {
    // An invalid reply or unavailable permission check must not erase the call's usage.
    return null;
  }
}

async function generate(
  d: LocalTitleDeps,
  hooks: HookRunner,
  claim: LocalTitleClaim,
  scope: LocalTitleHookScope,
  signal: AbortSignal,
) {
  let startedAt = Date.now();
  let result: PurposeChatResult | PurposeAttemptError;
  try {
    result = await d.purposes.chat(
      scope.orgId,
      "title",
      {
        system: [{ text: TITLE_PROMPT, cache: false }],
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: titleExcerpt(claim.prompt, claim.reply) }],
          },
        ],
        purpose: "title",
        tools: [],
        toolChoice: "none",
        maxOutputTokens: TITLE_MAX_OUTPUT_TOKENS,
      },
      signal,
      {
        hooks,
        scope,
        paramDefaults: TITLE_PARAM_DEFAULTS,
        localTitleAccess: (owner, s) => canDisclose(d, claim, owner, s),
        onDenied: (verdict) => auditDenial(d, scope, verdict),
        beforeSend: async () => {
          startedAt = Date.now();
        },
      },
    );
  } catch (error) {
    if (!(error instanceof PurposeAttemptError)) return null;
    result = error;
  }
  observe(d, hooks, scope, startedAt, result);
  const { provider, model, usage } = result;
  const title = await proposal(d, claim, scope, signal, result);
  return { cost: { provider, model, usage }, title: signal.aborted ? null : title };
}

/** A single committed attempt per exchange, with no model calls or extension checks under lock. */
export async function runLocalTitleJob(d: LocalTitleDeps, key: LocalTitleKey): Promise<void> {
  if (!d.hooks || d.signal?.aborted || currentStore()) return;
  const claim = await claimLocalTitle(d, key);
  if (!claim || d.signal?.aborted) return;
  const { orgId, accountId, conversationId } = claim;
  const scope: LocalTitleHookScope = Object.freeze({
    orgId,
    accountId,
    conversationId,
    conversationKind: "local",
    runId: "",
  });
  const bounded = linkSignals([d.signal]);
  bounded.deadline(TITLE_TIMEOUT_MS);
  let generated: Awaited<ReturnType<typeof generate>>;
  try {
    generated = await generate(d, d.hooks, claim, scope, bounded.signal);
  } finally {
    bounded.dispose();
  }
  if (!generated) return;
  const { written, usage } = await d.writes.writeLocalTitle(claim, generated.cost, generated.title);
  if (usage) await d.eventLog.notify(conversationId, usage.seq);
  if (written) await d.eventLog.publishChanged(conversationId, "title");
}
