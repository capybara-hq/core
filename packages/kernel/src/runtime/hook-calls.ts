import type {
  AvailableHook,
  ContentBlock,
  EmbeddingRequestHookPayload,
  HookContentBlock,
  HookMediaPlaceholder,
  HookModelMessage,
  HookModelRequest,
  HookParentScope,
  HookPayloads,
  HookScope,
  ImageRequestHookPayload,
  Logger,
  ModelRequest,
} from "@capybara-hq/plugin-sdk";
import type { AppendEvent, EventLog } from "../conversations/event-log.js";
import type { EventPayload } from "../conversations/events.js";
import type { HookOutcome, HookRegistry } from "../extensions/hooks.js";
import type { audit } from "../identity/audit.js";
import type { StepLog } from "./step-log.js";

/** What the runtime needs from the host's hook registry. */
export type HookRunner = Pick<HookRegistry, "run" | "has">;

/**
 * Kind of the conversation a run belongs to. Eval requests carry organization scope.
 */
export type ConversationKindForHooks = "chat" | "eval" | "subagent";

/** A denial as `run()` returns it. */
export type HookDenial = Extract<HookOutcome, { allowed: false }>;

/**
 * Conversation identity for hooks. A sub-agent carries its dispatch site. Model requests outside
 * a conversation use organization scope.
 */
export function hookScope(
  hooks: HookRunner | undefined,
  s: {
    conversationKind?: ConversationKindForHooks;
    orgId: string;
    accountId?: string;
    agentId?: string;
    agentVersion: number;
    conversationId: string;
    runId: string;
    parent?: HookParentScope | undefined;
  },
): HookScope | null {
  if (!hooks || (s.conversationKind !== "chat" && s.conversationKind !== "subagent")) return null;
  if (s.accountId === undefined || s.agentId === undefined) return null;
  return {
    orgId: s.orgId,
    accountId: s.accountId,
    agentId: s.agentId,
    agentVersion: s.agentVersion,
    conversationId: s.conversationId,
    runId: s.runId,
    ...(s.parent !== undefined && {
      parent: {
        conversationId: s.parent.conversationId,
        runId: s.parent.runId,
        callId: s.parent.callId,
      },
    }),
  };
}

/**
 * Fires observe-only hooks (`model.response`, `tool.postExecute`) without waiting. `signal` must be
 * run-scoped (not a per-call controller aborted when the call ends), or the hooks would be cut off.
 */
export function fireObserve<K extends "model.response" | "tool.postExecute">(
  hooks: HookRunner,
  mount: K,
  payload: HookPayloads[K],
  signal: AbortSignal,
  log: Pick<Logger, "warn">,
): void {
  if (!hooks.has(mount)) return;
  hooks.run(mount, payload, signal).catch((err: unknown) => {
    // run() only rejects when the caller aborted: nothing to do
    if (!signal.aborted) log.warn("observe hooks failed to dispatch", { mount, err });
  });
}

/** Decoded size of standard padded base64, in bytes. */
export const base64Bytes = (data: string): number => {
  let pad = 0;
  if (data.endsWith("==")) pad = 2;
  else if (data.endsWith("=")) pad = 1;
  return Math.max(0, Math.floor(data.length / 4) * 3 - pad);
};

/**
 * The `model.request` payload's request (F10, I-3): the request sent to the provider with every image,
 * document and file block replaced by a {@link HookMediaPlaceholder} (`kind`, `mediaType`, decoded
 * `size`), so hook payloads carry neither media bytes nor attachment ids. Media never sits outside
 * user messages, but every message is projected anyway. Building the copy also keeps the per-call
 * clone and freeze of the payload small. A `ref` source should never reach here (the kernel resolves
 * refs before sending); it becomes a placeholder of size 0 and logs a warning. `cacheTtl` is left
 * out (a transport option, not part of the hook payload).
 */
export function hookRequestOf(request: ModelRequest, log?: Pick<Logger, "warn">): HookModelRequest {
  let refs = 0;
  const project = (b: ContentBlock): HookContentBlock => {
    if (b.type !== "image" && b.type !== "document" && b.type !== "file") return b;
    if (b.source.kind === "ref") refs++;
    return {
      type: "media_omitted",
      kind: b.type,
      mediaType: b.mediaType,
      size: b.source.kind === "base64" ? base64Bytes(b.source.data) : 0,
    } satisfies HookMediaPlaceholder;
  };
  const messages = request.messages.map(
    (m): HookModelMessage =>
      m.role === "system" ? m : { role: m.role, content: m.content.map(project) },
  );
  if (refs > 0) {
    log?.warn("attachment refs reached a model.request hook payload", {
      model: request.model,
      refs,
    });
  }
  // cacheTtl is a transport option: hook payloads stay as they were (idle compaction spec §8.1)
  const { cacheTtl: _transport, ...rest } = request;
  return { ...rest, messages };
}

/** Where a denial is recorded (conversation, run, actor and the idem key of its `hook_denied`). */
export interface DenialSite {
  orgId: string;
  conversationId: string;
  runId: string;
  accountId?: string;
  agentId?: string;
  idemKey: string;
}

/** The `hook_denied` event of a denial (not model-visible: request building skips it). */
export function hookDeniedEvent(
  at: DenialSite,
  mount: Extract<AvailableHook, "model.request" | "tool.preExecute">,
  denial: HookDenial,
  where: { step: number; attempt?: number; callId?: string },
): AppendEvent & { type: "hook_denied"; payload: EventPayload<"hook_denied"> } {
  return {
    type: "hook_denied",
    runId: at.runId,
    idemKey: at.idemKey,
    payload: {
      mount,
      plugin: denial.plugin,
      reason: denial.reason,
      cause: denial.cause,
      step: where.step,
      ...(where.attempt !== undefined && { attempt: where.attempt }),
      ...(where.callId !== undefined && { callId: where.callId }),
    },
  };
}

/**
 * The `hook.denied` audit entry of a denial. For an R10 denial (`preflight`) it says that no plugin ran
 * and that the named plugin is only the first policy plugin on the mount.
 */
export function hookDeniedAudit(
  at: DenialSite,
  payload: EventPayload<"hook_denied">,
  denial: HookDenial,
): AuditEntry {
  return {
    ...(at.accountId !== undefined && { actorAccountId: at.accountId }),
    orgId: at.orgId,
    action: "hook.denied",
    target: at.conversationId,
    detail: {
      ...payload,
      conversationId: at.conversationId,
      runId: at.runId,
      ...(at.agentId !== undefined && { agentId: at.agentId }),
      ...denialAuditDetail(denial),
    },
  };
}

/** The denial's audit-only fields: the raw hook error and the R10 / M-1 / spec A §6 markers. */
function denialAuditDetail(denial: HookDenial): Record<string, unknown> {
  return {
    // the raw hook error: audit only, never in the conversation event (Ruling R12)
    ...(denial.detail !== undefined && { error: denial.detail }),
    ...(denial.preflight
      ? { preflight: true, firstPolicyPlugin: denial.plugin, causedByPlugin: false }
      : {}),
    // M-1: the named plugin is enabled but not loaded on the replica that handled the call
    ...(denial.notLoaded ? { notLoaded: true } : {}),
    // layering spec A §6: the named plugin's effective config is not valid in the organization
    ...(denial.needsConfig ? { needsConfig: true } : {}),
  };
}

/**
 * The `hook.denied` audit entry of a denied embedding call (`ctx.models.embed`, spec B §5.4): no
 * actor and no conversation; the target is the calling extension. The detail has the same fields
 * as a conversation denial's (mount, plugin, sanitized reason, cause, raw error, markers) plus the
 * call's purpose, extension, embedding purpose and model.
 */
export function embeddingDeniedAudit(
  call: Pick<
    EmbeddingRequestHookPayload,
    "orgId" | "extension" | "embeddingPurpose" | "provider" | "model"
  >,
  denial: HookDenial,
): AuditEntry {
  return {
    orgId: call.orgId,
    action: "hook.denied",
    target: call.extension,
    detail: {
      mount: "model.request",
      plugin: denial.plugin,
      reason: denial.reason,
      cause: denial.cause,
      purpose: "embedding",
      extension: call.extension,
      embeddingPurpose: call.embeddingPurpose,
      provider: call.provider,
      model: call.model,
      ...denialAuditDetail(denial),
    },
  };
}

/**
 * The `hook.denied` audit entry of a denied image generation call (`ctx.models.generateImage`,
 * image generation spec §5.6): as {@link embeddingDeniedAudit}, with the call's image purpose.
 */
export function imageDeniedAudit(
  call: Pick<ImageRequestHookPayload, "orgId" | "provider" | "model"> & {
    extension: string;
    imagePurpose: string;
  },
  denial: HookDenial,
): AuditEntry {
  return {
    orgId: call.orgId,
    action: "hook.denied",
    target: call.extension,
    detail: {
      mount: "model.request",
      plugin: denial.plugin,
      reason: denial.reason,
      cause: denial.cause,
      purpose: "image",
      extension: call.extension,
      imagePurpose: call.imagePurpose,
      provider: call.provider,
      model: call.model,
      ...denialAuditDetail(denial),
    },
  };
}

/** The audit entry for an eval denial that has no replay conversation. */
export function evalDeniedAudit(
  at: {
    orgId: string;
    runId: string;
    caseId: string;
    resultId: string;
    evaluation: "step" | "judge";
  },
  denial: HookDenial,
): AuditEntry {
  const { orgId, resultId, runId, caseId, evaluation } = at;
  return {
    orgId,
    action: "hook.denied",
    target: resultId,
    detail: {
      runId,
      caseId,
      evaluation,
      mount: "model.request",
      purpose: "eval",
      plugin: denial.plugin,
      reason: denial.reason,
      cause: denial.cause,
      ...denialAuditDetail(denial),
    },
  };
}

/** Audit entry shape (the argument of `audit()`). */
export type AuditEntry = Parameters<typeof audit>[1];

/**
 * Writes a model request's `hook_denied` event and its audit entry in one transaction (the tool path
 * writes them with the `tool_result` instead). Idempotent by idem key: a resumed run that finds the
 * denial rethrows it before running the hooks again, so no second audit entry is written.
 */
export async function recordHookDenial(
  d: { eventLog: EventLog; stepLog: Pick<StepLog, "appendAudited"> },
  at: DenialSite,
  mount: Extract<AvailableHook, "model.request" | "tool.preExecute">,
  denial: HookDenial,
  where: { step: number; attempt?: number; callId?: string; purpose?: "eval" },
): Promise<void> {
  if (await d.eventLog.findByIdem(at.conversationId, at.idemKey)) return;
  const event = hookDeniedEvent(at, mount, denial, where);
  const entry = hookDeniedAudit(at, event.payload, denial);
  if (where.purpose) entry.detail = { ...entry.detail, purpose: where.purpose };
  const written = await d.stepLog.appendAudited(at.conversationId, [event], entry);
  if (written.length > 0) {
    await d.eventLog.notify(at.conversationId, Math.max(...written.map((e) => e.seq)));
  }
}
