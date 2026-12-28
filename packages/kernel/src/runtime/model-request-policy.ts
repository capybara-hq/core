import type {
  ContentBlock,
  HookScope,
  LocalTitleHookScope,
  Logger,
  ModelCallRequestHookPayload,
  ModelRequest,
  ModelRequestHookPayload,
  ModelUsage,
  ParamValue,
  StopReason,
} from "@capybara-hq/plugin-sdk";
import type { ModelRef } from "../agents/definition.js";
import { ApiError } from "../errors.js";
import type { ModelBudgetSite } from "../models/budget-admission.js";
import type { PurposeTarget } from "../models/purposes.js";
import { estimateTokens } from "./context/tokens.js";
import { type HookDenial, type HookRunner, hookRequestOf } from "./hook-calls.js";
import { currentExecutionClaim } from "./run-execution.js";

export class ModelRequestDenied extends ApiError {
  constructor(readonly verdict: HookDenial) {
    super("model.hook_denied", verdict.reason);
  }
}

type LocalTitleAccess = (
  scope: Readonly<LocalTitleHookScope>,
  signal: AbortSignal,
) => Promise<boolean>;

export interface ChatRequestSite {
  orgId: string;
  provider: string;
  model: string;
  hooks: HookRunner | undefined;
  purpose: ModelCallRequestHookPayload["purpose"] | "eval";
  scope?: HookScope | LocalTitleHookScope | null | undefined;
  budgetSite?: ModelBudgetSite | undefined;
  localTitleAccess?: LocalTitleAccess | undefined;
  step: number;
  attempt: number;
}

export interface PurposeChatResult {
  content: ContentBlock[];
  stopReason: StopReason;
  usage: ModelUsage;
  provider: string;
  model: string;
}

export interface ModelAttempt {
  started: boolean;
  authorizedInputTokens?: number;
}

export type PurposeChatOptions = {
  onDenied?: (verdict: HookDenial) => Promise<void>;
  beforeSend?: (target: ModelRef, request: ModelRequest) => Promise<void>;
  paramDefaults?: Record<string, ParamValue>;
} & (
  | {
      hooks: HookRunner | undefined;
      scope?: HookScope | null | undefined;
      fallback?: PurposeTarget;
      budgetSite?: ModelBudgetSite;
      step?: number;
      localTitleAccess?: never;
    }
  | {
      hooks: HookRunner;
      scope: LocalTitleHookScope;
      localTitleAccess: LocalTitleAccess;
      fallback?: never;
      budgetSite?: never;
      step?: 0;
    }
);

export async function authorizeModelRequest(
  hooks: HookRunner | undefined,
  payload: () => ModelRequestHookPayload,
  signal: AbortSignal,
  policyOnly = false,
): Promise<void> {
  signal.throwIfAborted();
  if (!hooks?.has("model.request")) return;
  const request = payload();
  const verdict = policyOnly
    ? await hooks.run("model.request", request, signal, { policyOnly: true })
    : await hooks.run("model.request", request, signal);
  if (!verdict.allowed) throw new ModelRequestDenied(verdict);
  signal.throwIfAborted();
}

function invalid(): never {
  throw new Error("Invalid local title request");
}

export interface LocalTitleDispatch {
  check(signal: AbortSignal): Promise<void>;
  start(): void;
}

/** A local title can only use the owner's actual conversation for budget admission.
 * In particular a native execution claim would take precedence over this conversation. */
function localOwner(site: ChatRequestSite, scope: LocalTitleHookScope) {
  const { orgId, accountId, conversationId } = scope;
  if (
    site.purpose !== "title" ||
    site.step !== 0 ||
    site.attempt !== 1 ||
    site.budgetSite !== undefined ||
    !site.hooks ||
    currentExecutionClaim() ||
    scope.conversationKind !== "local" ||
    scope.runId !== "" ||
    orgId !== site.orgId ||
    !orgId.trim() ||
    !accountId.trim() ||
    !conversationId.trim() ||
    "agentId" in scope ||
    "agentVersion" in scope ||
    "parent" in scope ||
    "extension" in scope
  )
    invalid();
  return Object.freeze({
    orgId,
    accountId,
    conversationId,
    conversationKind: "local",
    runId: "",
  } as const);
}

/** Copy the only request shape the title worker can supply. The worker selects the
 * bounded excerpts. The policy and the provider must see the same plain text. */
function titleRequest(req: ModelRequest): ModelRequest {
  const system = req.system[0];
  const message = req.messages[0];
  const block = message?.role === "user" ? message.content[0] : undefined;
  if (
    req.tools.length !== 0 ||
    req.toolChoice !== "none" ||
    (req.purpose !== undefined && req.purpose !== "title") ||
    req.system.length !== 1 ||
    !system ||
    system.cache !== false ||
    typeof system.text !== "string" ||
    req.messages.length !== 1 ||
    message?.role !== "user" ||
    message.content.length !== 1 ||
    block?.type !== "text" ||
    typeof block.text !== "string"
  )
    invalid();
  return {
    model: req.model,
    system: [{ text: system.text, cache: false }],
    messages: [{ role: "user", content: [{ type: "text", text: block.text }] }],
    tools: [],
    toolChoice: "none",
    maxOutputTokens: req.maxOutputTokens,
    params: structuredClone(req.params),
    ...(req.purpose && { purpose: req.purpose }),
  };
}

export async function authorizeChat(
  site: ChatRequestSite,
  request: ModelRequest,
  signal: AbortSignal,
  boundOrg: string | undefined,
  log?: Pick<Logger, "warn">,
  attempt?: ModelAttempt,
): Promise<{
  request: ModelRequest;
  budgetSite: ModelBudgetSite | undefined;
  check?: LocalTitleDispatch["check"];
}> {
  const { hooks, scope, purpose, budgetSite, localTitleAccess, ...fields } = site;
  if (scope && "conversationKind" in scope) {
    const owner = localOwner(site, scope);
    if (boundOrg !== owner.orgId || typeof localTitleAccess !== "function") invalid();
    const copy = titleRequest(request);
    const check = async (s: AbortSignal) => {
      s.throwIfAborted();
      if ((await localTitleAccess(owner, s)) !== true)
        throw new Error("Local title access withdrawn");
      s.throwIfAborted();
    };
    await check(signal);
    await authorizeModelRequest(
      hooks,
      () => ({
        ...owner,
        model: site.model,
        provider: site.provider,
        purpose: "title",
        step: 0 as const,
        attempt: 1 as const,
        request: hookRequestOf(structuredClone(copy), log),
      }),
      signal,
    );
    if (attempt)
      attempt.authorizedInputTokens = estimateTokens(copy.messages, copy.system, copy.tools);
    return { request: copy, budgetSite: { conversationId: owner.conversationId }, check };
  }
  if (localTitleAccess !== undefined) invalid();
  await authorizeModelRequest(
    hooks,
    () => {
      const payload = { ...fields, request: hookRequestOf(request, log) };
      return scope && purpose !== "eval"
        ? { ...scope, ...payload, purpose }
        : { ...payload, purpose };
    },
    signal,
    purpose === "eval",
  );
  return { request, budgetSite: budgetSite ?? scope ?? undefined };
}
