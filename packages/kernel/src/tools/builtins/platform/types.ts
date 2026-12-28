import type { ToolSpec } from "@capybara-hq/plugin-sdk";
import { asPlatform, withOrgScope } from "../../../infra/database/org-scope.js";
import type { KernelLogger } from "../../../log.js";
import type { OrgSettings } from "../../../orgs/settings.service.js";
import type { ActorFacts } from "../../../platform/actor.js";
import type { AgentDocTopic } from "../../../platform/agent-docs.js";
import type { ErrorRole } from "../../../platform/errors.js";
import type { FileRefs } from "../../../platform/file-ref.js";
import type { OperationContext, PlatformOperation } from "../../../platform/operation.js";
import type { PlatformOperations } from "../../../platform/registry.js";
import type { SealedInputs } from "../../../platform/sealed-inputs.js";
import type { BuiltinCallContext, CallPolicyContext } from "../../registry.js";

/** The most entries of a list in one result (operations that page return `next`). */
export const LIST_MAX = 50;
/** The most operations `search` returns. */
export const SEARCH_MAX = 20;

export const ACTIONS = ["browse", "search", "describe", "call", "read"] as const;
export type Action = (typeof ACTIONS)[number];

export interface PlatformInput {
  action: Action;
  domain?: string;
  query?: string;
  operation?: string;
  params?: Record<string, unknown>;
  topic?: string;
}

/**
 * The input schema. `domain` is an enum of the registered domain ids, so the model picks a real id
 * from the schema instead of guessing one (`browseDomain` still refuses an unknown id).
 */
export function platformInputSchema(domainIds: readonly string[]): ToolSpec["inputSchema"] {
  return {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [...ACTIONS],
        description:
          'browse: the domains and the method, or one domain\'s operations with "domain"; search: ' +
          'operations matching "query"; describe: one operation\'s full definition; call: run ' +
          '"operation" with "params"; read: a documentation topic, or the list of topics without ' +
          '"topic".',
      },
      domain: {
        type: "string",
        enum: [...domainIds],
        description: "For browse: the domain whose operations to list.",
      },
      query: {
        type: "string",
        maxLength: 200,
        description: "For search: words to look for in operation ids and descriptions.",
      },
      operation: {
        type: "string",
        maxLength: 100,
        description: 'For describe and call: an operation id, e.g. "skills.list".',
      },
      params: {
        type: "object",
        description:
          "For call: the operation's input, matching the inputSchema describe returned. Pass " +
          '"cursor" from a previous result\'s "next" to get the next page.',
      },
      topic: {
        type: "string",
        maxLength: 100,
        description: "For read: a topic id from the topic list.",
      },
    },
    required: ["action"],
    additionalProperties: false,
  };
}

/** What the tool needs; `BuiltinTools` passes the Nest providers. */
export interface PlatformToolDeps {
  ops: Pick<PlatformOperations, "domains" | "inDomain" | "get" | "search">;
  actor: { facts(ctx: CallPolicyContext): Promise<ActorFacts> };
  docs: { topics(): AgentDocTopic[]; read(id: string): string | null };
  /** The org setting `platformTool`. */
  setting(orgId: string): Promise<OrgSettings["platformTool"]>;
  /** How long a precheck may take; default `PRECHECK_TIMEOUT_MS` (a test seam). */
  precheckTimeoutMs?: number;
  /** A precheck that throws is logged (warn) and one that times out (debug), with the op id. */
  log?: Pick<KernelLogger, "warn"> & Partial<Pick<KernelLogger, "debug">>;
  /** The person's sealed values (`personInputs`); absent: no write has person fields. */
  sealed?: Pick<SealedInputs, "consume">;
  /**
   * The person field paths a secure input request asked for (its stored `detail.personFields`), or
   * null when it is not this call's submitted secure input in the org: what the call's values are
   * bound to.
   */
  secureInputPaths?(
    secureInputId: string,
    call: { orgId: string; runId: string; callId: string },
  ): Promise<string[] | null>;
  /** Resolves a write's file reference (`op.fileRef`); absent: no write takes a file. */
  files?: Pick<FileRefs, "resolve">;
  /**
   * The sha256 of the file an approval's card showed (its stored `detail.file`), or null when it
   * has none or is not this call's approved approval in the org: what an approved call's file is
   * bound to.
   */
  approvalFileSha256?(
    approvalId: string,
    call: { orgId: string; runId: string; callId: string },
  ): Promise<string | null>;
}

/**
 * The operation context of a confirmation (`confirmFor`, `summary`): the runtime's ids, never
 * input. Nothing aborts it; it only reads.
 */
export const confirmCtx = (ctx: CallPolicyContext, errorRole: ErrorRole): OperationContext => ({
  orgId: ctx.orgId,
  actorAccountId: ctx.accountId,
  agentId: ctx.agentId,
  conversationId: ctx.conversationId,
  runId: ctx.runId,
  ...(ctx.callId !== undefined && { callId: ctx.callId }),
  signal: new AbortController().signal,
  errorRole,
});

export const factsCtx = (ctx: BuiltinCallContext): CallPolicyContext => ({
  orgId: ctx.orgId,
  accountId: ctx.accountId,
  agentId: ctx.agentId,
  conversationId: ctx.conversationId,
  runId: ctx.runId ?? null,
});

/** Called only after the runtime actor is authorized for the operation. */
export function inOperationScope<T>(op: PlatformOperation, orgId: string, run: () => T): T {
  // org-filter: deployment-wide operation restricted to a verified super admin.
  return "superAdmin" in op.authz
    ? asPlatform(`Run verified super admin operation ${op.id}`, run)
    : withOrgScope(orgId, run);
}
