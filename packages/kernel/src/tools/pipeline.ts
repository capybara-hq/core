import { posix } from "node:path";
import {
  CARD_BADGE_MAX,
  CARD_TEXT_MAX,
  type ConnectorSession,
  type ConversationSource,
  canonicalHost,
  DeviceAccessError,
  type FormAnswer,
  type InputForm,
  type InputRequired,
  isSandboxWriteDenied,
  type Logger,
  type NetworkBlockLayer,
  OPERATION_RULES_MAX_PRIVATE_HOSTS,
  parseToolKey,
  type ServiceBlockedHost,
  type SiteAccessApproval,
  type ToolCallContext,
  type ToolDisplay,
  ToolError,
  validateInputForm,
  validatePrivateHost,
  validateToolDisplay,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import type { AgentDefinition } from "../agents/definition.js";
import {
  appendMissingGrant,
  connectionGrantKey,
  networkGrantKey,
  reviewHoldKey,
  UNATTENDED_CONNECTION_ERROR,
  UNATTENDED_ELICITATION_NOTE,
  UNATTENDED_QUESTION_ERROR,
  type UnattendedRun,
  unattendedFails,
  unattendedRules,
  unattendedRunOf,
} from "../automations/unattended.js";
import {
  backgroundMaxSeconds,
  managedStartedText,
  type OutsideSandboxExec,
  outsideExecSubject,
} from "../background/launch.js";
import { ConversationApprovalProfile } from "../conversations/approval-profile.js";
import { AttachmentsService } from "../conversations/attachments.service.js";
import { type AppendEvent, EventLog } from "../conversations/event-log.js";
import {
  COMMAND_ASK_MAX_CHARS,
  COMMAND_ASK_TEXT_MAX_CHARS,
  type ConversationEvent,
  type EventPayload,
  type ReviewRecord,
  type ToolView,
  ToolViewSchema,
} from "../conversations/events.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  type ReportedSiteAccess,
  siteAccessDetailHash,
  siteAccessInstallActive,
} from "../device-access/site-access-request.js";
import { DeviceSiteGrants } from "../device-access/site-grants.js";
import { ConversationDevices } from "../devices/conversation-devices.js";
import { coversExpansion, liveDelegation } from "../devices/live-delegation.js";
import { PROJECT_CONFIRMATION_REQUIRED } from "../devices/project-confirmation.js";
import { pathAgainstWorkingRoot } from "../devices/working-root.js";
import { ApiError } from "../errors.js";
import { EffectiveConfigs, NEEDS_CONFIG_REASON } from "../extensions/effective-config.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { clipText } from "../extensions/hooks.js";
import { ExtensionHost } from "../extensions/host.js";
import {
  ExtensionUnloadedError,
  PLUGIN_UNLOADED_TOOL_ERROR,
  PLUGIN_WITHDRAWN_TOOL_ERROR,
  RegistrationWithdrawnError,
} from "../extensions/inflight.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { ISOLATION_UNAVAILABLE_MESSAGE, ReplicaStatusStore } from "../extensions/sources.js";
import { audit } from "../identity/audit.js";
import { sha256Hex } from "../identity/hash.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  TransactionHost,
  withTransactionFencePrelude,
} from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
import type { KernelLogger } from "../log.js";
import { type OrgRole, roleAtLeast } from "../orgs/roles.js";
import { UNCERTAIN_COMMAND_TEXT, UNKNOWN_RESULT_TEXT } from "../runtime/context/pairing.js";
import {
  type AuditEntry,
  type ConversationKindForHooks,
  fireObserve,
  type HookRunner,
  hookDeniedAudit,
  hookDeniedEvent,
  hookScope,
} from "../runtime/hook-calls.js";
import { type SubagentParent, subagentWaitingIdemKey, type WaitingFor } from "../runtime/loop.js";
import { assistantIdemKey, MAX_STEP_MODEL_CALLS, modelCallIdemKey } from "../runtime/model-call.js";
import { currentExecutionClaim, RunExecution } from "../runtime/run-execution.js";
import { rootSurfaceOf } from "../runtime/subagents/child.js";
import type { DispatchArgs, DispatchOutcome } from "../runtime/subagents/dispatch.js";
import { type MessageOutcome, SubagentMessages } from "../runtime/subagents/messages.js";
import { pairStoppedForks } from "../runtime/subagents/skill-fork.js";
import { SubagentsService } from "../runtime/subagents/subagents.service.js";
import { accountAuthority } from "../sandbox/device-call-authority.js";
import {
  type LoopbackGrantKey,
  type LoopbackGrantRow,
  LoopbackGrants,
  LoopbackLimitError,
  loopbackRefusal,
} from "../sandbox/loopback-grants.js";
import { NetworkGrants, type NetworkRunState } from "../sandbox/network-grants.js";
import { SandboxOperationAuthority } from "../sandbox/operation-authority.js";
import { outsideSandboxConsentText } from "../sandbox/outside-consent-text.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionAutoGrants } from "../sandbox/permission-auto-grants.js";
import { PermissionCallGrants } from "../sandbox/permission-call-grants.js";
import type {
  PermissionCallBinding,
  PermissionCandidate,
} from "../sandbox/permission-call-types.js";
import { PermissionFacts, permissionScopeHash } from "../sandbox/permission-facts.js";
import { browserDestination } from "../sandbox/private-destination.js";
import {
  type CommandReview,
  isSessionGrantableRule,
  type ReviewVerdict,
} from "../sandbox/review/index.js";
import {
  approverForCrossing,
  buildPermissionCandidate,
  crossingOfCandidate,
  ESCALATION_RETRY_HINT,
  ESCALATION_UNATTENDED_WHY,
  escalationRefusedText,
  isEscalatedCall,
  permissionCandidateHash,
  withinDirectory,
} from "../sandbox/review/permission-candidate.js";
import {
  CommandReviewService,
  LOOPBACK_FULL_ACCESS_REASON,
} from "../sandbox/review/review.service.js";
import { SandboxService } from "../sandbox/sandbox.service.js";
import { skillLoadOfferedIn } from "../skills/catalog.js";
import {
  type ApprovalRecord,
  type ApprovalScope,
  ApprovalsService,
  type CommandAskDetail,
  type KeptToolResult,
  type NetworkAskDetail,
  networkAskHosts,
} from "./approvals.service.js";
import { Breaker, breakerOpenMessage } from "./breaker.js";
import { BUILTIN, SEND_MESSAGE, SUBAGENT_HANDBACK, TOOL_SEARCH } from "./builtin-names.js";
import { AGENT_TOOL, AgentToolInput } from "./builtins/agent.js";
import { HandbackInput } from "./builtins/handback.js";
import { generateImagePaths } from "./builtins/image/paths.js";
import {
  BASH_SPILL_CHARS,
  type BashInput,
  planOutsideExec,
  recoveredBashResult,
} from "./builtins/sandbox/bash.js";
import { admissionUnavailableText, SCOPE_DENIED_TOOL_TEXT } from "./builtins/sandbox/common.js";
import {
  DEVICE_CODE_PATTERN,
  deviceCodeIdemKey,
  GITHUB_DEVICE_LOGIN_URL,
} from "./builtins/sandbox/device-code.js";
import { DEVICE_OF_ANOTHER_ACCOUNT_TEXT } from "./builtins/sandbox/device-owner.js";
import { SendMessageInput } from "./builtins/send-message.js";
import { isAlwaysLoaded, notLoadedText } from "./builtins/tool-search.js";
import { toolCallDeadlines } from "./call-deadline.js";
import {
  attachCallScope,
  type CallScope,
  mergeServiceHosts,
  serviceHostKey,
  stillStartingUnsent,
} from "./call-scope.js";
import { canonicalJson } from "./canonical-json.js";
import { ConnectorDisabled } from "./connector-disabled.js";
import {
  CONNECTOR_REFERENCE_MAX_TTL_MS,
  type ConnectorReferenceAuth,
  ConnectorReferences,
  connectorAuth,
} from "./connector-references.js";
import {
  type AuthInjection,
  type ConnectorAuth,
  CredentialMissing,
  Credentials,
} from "./credentials.js";
import { ToolDrift } from "./drift.js";
import { ElicitationSession } from "./elicitation.js";
import {
  loopbackGrantedNote,
  loopbackNotAppliedNote,
  loopbackPendingNote,
  loopbackReviewDeniedNote,
  planLoopbackAsk,
} from "./loopback-asks.js";
import {
  addressEscalationHint,
  blockedEventHosts,
  clipKept,
  type DenialHint,
  denialHintFor,
  deviceAskTerms,
  MAX_NETWORK_ASKS_PER_RUN,
  NETWORK_ASK_KEPT_MAX_BYTES,
  type NetworkPlan,
  networkBlockedIdemKey,
  otherAskPendingNote,
  PRIVATE_ASK_OFFER,
  planNetworkAsk,
  type ReportedHost,
  serviceAskedNote,
  serviceAskTerms,
  settledNetworkNotes,
  tooManyNote,
  unattendedNetworkNote,
  withNetworkNotes,
} from "./network-asks.js";
import {
  type OrgToolPolicyRevision as OrgAskRevision,
  readOrgToolPolicy,
} from "./org-tool-policies.js";
import { OrgToolSwitches, toolTurnedOffReason } from "./org-tool-switches.js";
import { renderResult, resolveOutputRefs, spillIfLarge, ToolOutputs } from "./outputs.js";
import { createDecidePolicy, type GrantKind } from "./policy.js";
import {
  type QuestionAskInput,
  type QuestionCarried,
  type QuestionRecord,
  QuestionsService,
  TooManyWatchedWaitsError,
} from "./questions.service.js";
import { redactDeep, redactorFor } from "./redact.js";
import {
  type AgentTools,
  type BuiltinCallContext,
  type CallPolicy,
  type ResolvedTool,
  ToolRegistry,
  type ToolResultMedia,
} from "./registry.js";
import { runResourceTool } from "./resources.js";
import { type StoreResultImage, storeResultImages } from "./result-images.js";
import { ToolAskReview, type ToolAskReviewer } from "./tool-review.js";
import { validateInput } from "./validate.js";

// ---- 模型可见文案（英文） ----

/** 审批被拒绝。 */
export const APPROVAL_DENIED_TEXT = "The user denied this tool call.";

/**
 * The denied call's result when the approver gave a reason (model-visible, in the log). "An
 * approver": under role escalation an admin, not the requester, decides.
 */
export const approvalDeniedText = (reason: string | null): string =>
  reason === null ? APPROVAL_DENIED_TEXT : `An approver denied this tool call. Reason: ${reason}`;
/** 审批超时（按拒绝）。 */
export const approvalExpiredText = (hours: number) =>
  `Approval timed out after ${hours}h; treated as denied.`;
/** 等待审批期间 run 被中止。 */
export const APPROVAL_CANCELLED_TEXT = "The run was stopped while waiting for approval.";
/** A person field refused on the approval card as leaked, for a call that then did not run. */
export const leakedOnCardText = (path: string): string =>
  `The person's \`${path}\` appeared in the conversation earlier and was refused as leaked; ask them to rotate it.`;
/**
 * A call that ended without running: its text, then the leaked-on-card line per person field the
 * approval card refused as leaked (`detail.leakedFields`), so the agent has the key rotated.
 */
export const withLeakedOnCard = (text: string, leakedFields: readonly string[] | undefined) =>
  leakedFields === undefined || leakedFields.length === 0
    ? text
    : [text, ...leakedFields.map(leakedOnCardText)].join("\n");
/** What the review held: a shell command, a file write, or a file read outside the scope. */
export type ReviewKind = "command" | "write" | "read";
/**
 * The command review's deny text (auto mode spec §5.4, P-D12): the model-visible reason and what it
 * can do instead. `kind` says whether a shell command, a file write or a file read was held.
 */
export const commandDeniedText = (reason: string, kind: ReviewKind): string =>
  kind === "write"
    ? `This write is blocked by review: ${reason}. Write it another way or ask the user to allow it.`
    : kind === "read"
      ? `This read is blocked by review: ${reason}. Read another file or ask the user to allow it.`
      : `Command blocked by review: ${reason}. Do the work another way or ask the user to run it.`;
/**
 * A command (or write, or read) the review held in an unattended run: no one can answer, so it is a
 * deny at once — no approval, no grant (P-D3); the task run records the held class
 * (`reviewHoldKey`).
 */
export const commandUnattendedText = (reason: string, kind: ReviewKind): string =>
  kind === "command"
    ? `This command needs approval (${reason}), and no one can approve it now; do the work another way or leave it for the person.`
    : `This ${kind} needs approval (${reason}), and no one can approve it now; do it another way or leave it for the person.`;
/**
 * A command longer than the ask ceiling (`COMMAND_ASK_MAX_CHARS`): it cannot be shown for approval,
 * and an approval must bind the whole text, so the call is refused before any approval exists.
 */
export const commandTooLongReason = (chars: number): string =>
  `The command is ${chars} characters long; commands over ${COMMAND_ASK_MAX_CHARS} are too long to review and approve.`;
/** The model-visible result of a command over the ask ceiling (actionable, English). */
export const commandTooLongText = (chars: number): string =>
  `This command is too long to review (${chars} characters; the limit is ${COMMAND_ASK_MAX_CHARS}). Split it into shorter commands; long inline scripts are reviewed as code the review cannot read.`;
/** The person declined a held command, write or read (P-D12); `reason` is what they said, if any. */
export const commandDeclinedText = (reason: string | null, kind: ReviewKind): string => {
  const what =
    kind === "write" ? "this write" : kind === "read" ? "this read" : "to run this command";
  return reason === null
    ? `The user declined ${what}. Continue without it or ask the user.`
    : `The user declined ${what}: ${reason}. Continue without it or ask the user.`;
};
/** 等待用户输入期间 run 被中止。 */
export const INPUT_CANCELLED_TEXT = "The run was stopped while waiting for user input.";
/**
 * The result of an `AskUserQuestion` call whose question the user skipped by sending a message
 * (reply-while-question spec §7.1): the message follows in the log as an ordinary user message.
 */
export const QUESTION_SKIPPED_TEXT =
  "The user did not answer this question and sent a message instead; read it below and continue.";
/** The result of any other tool's input request (extension `input_required`, MCP elicitation) skipped by a message. */
export const INPUT_SKIPPED_TEXT =
  "The user did not provide the requested input and sent a message instead; read it below and continue. Call the tool again only if it is still needed.";
/**
 * The result of a watched wait (`InputRequired.watch`) ended by the person's message (browser long
 * waits spec §5.2): ending a wait by writing is not a tool failure.
 */
export const WAIT_SKIPPED_TEXT =
  "The user sent a message while this wait was running, which ended it; read the message below and continue. Call the tool again only if the wait is still needed.";
/** A watched ask over `tools.maxWatchedWaitsPerAccount` (spec §5.2). */
export const TOO_MANY_WATCHED_WAITS_TEXT =
  "Too many waits are running for this user; end one, or finish and let an automation check later.";
/** A tool asked for a watched wait without a registered watcher (spec §5.2). */
export const watchWithoutWatcherText = (key: string): string =>
  `Tool ${key} asked for a watched wait but registers no watcher.`;
/** 同一调用连续请求输入超过上限。 */
export const TOO_MANY_INPUT_REQUESTS_TEXT = "Tool requested user input too many times.";
/** run 已被中止 / 到达截止时间，调用尚未开始执行。 */
export const RUN_STOPPED_TEXT = "The run was stopped before this tool call was executed.";
/**
 * A call with person fields in an unattended run (ruling R6): no person is there to type the
 * values on the card.
 */
export const PERSON_FIELDS_UNATTENDED_TEXT =
  "This write needs the person to enter values on the web; it cannot run unattended.";
/**
 * A call with person fields whose ask would go to a role instead of the person (ruling R5): only the
 * person the run works for may type the values, and they lack the role.
 */
export const PERSON_FIELDS_ROLE_TEXT =
  "This write needs the person you work for to enter values; they lack the role. Ask an admin to do it on the web.";
/**
 * A call only the person may confirm (`CallPolicy.personOnly`: its result is shown once to the
 * run's person) in an unattended run: nobody is there to read it.
 */
export const PERSON_ONLY_UNATTENDED_TEXT =
  "This write shows its result once, on the web, to the person you work for, and no one is there to read it; it cannot run unattended.";
/**
 * A call that changes what the person consents to (`CallPolicy.personDecides`) in an unattended
 * run: only that person decides it, and nobody is there.
 */
export const PERSON_DECIDES_UNATTENDED_TEXT =
  "This write changes what the person you work for consents to, so only they can confirm it, and no one is there; it cannot run unattended. Ask them to make the change on the web.";
/** A call only the person may confirm whose ask would go to a role instead of the person. */
export const PERSON_ONLY_ROLE_TEXT =
  "This write shows its result once to the person you work for, so it runs only for them, and they lack the role. Ask an admin to do it on the web.";
/**
 * The review model declined, under Approve for me, a call whose approval would have gone to the
 * person (profiles govern every approval, R3): nothing ran.
 */
export const toolReviewDeniedText = (reason: string): string =>
  `The review model declined this call for the person (Approve for me): ${reason} Nothing ran. Tell the person what you wanted to do and why; they can do it themselves, or switch this conversation to Request approval and approve it when you call again.`;
/** The reason recorded when Auto runs an approval addressed to the person (R2). */
export const TOOL_AUTO_REASON = "Auto runs approvals addressed to the person without asking.";
/** The person cancelled the secure input request of a call with person fields (R4): nothing ran. */
export const secureInputCancelledText = (id: string): string =>
  `The person cancelled secure input ${id}, so nothing ran. Never ask for the value in the conversation; call the operation again only if the person asks for it.`;
/** A secure input request expired unanswered (R4): nothing ran. */
export const secureInputExpiredText = (id: string, hours: number): string =>
  `Secure input ${id} expired after ${hours} h without the person submitting it, so nothing ran. Call the operation again if it is still needed.`;
/** 调用执行中 run 被中止 / 到达截止时间。 */
export const RUN_STOPPED_DURING_TEXT =
  "The run was stopped while this tool call was running; its outcome is unknown. Verify before retrying.";

/** The fixed result of a call whose input request was skipped by a message (spec §7.1). */
const skippedResult = (
  toolKey: string,
  watch = false,
): { content: string; isError: boolean; display: ToolDisplay } =>
  watch
    ? {
        content: WAIT_SKIPPED_TEXT,
        isError: false,
        display: { summary: { zh: "等待因新消息结束", en: "Wait ended by your message" } },
      }
    : toolKey === "AskUserQuestion"
      ? {
          content: QUESTION_SKIPPED_TEXT,
          isError: false,
          display: {
            summary: {
              zh: "用户没有回答，直接发了消息",
              en: "User sent a message instead of answering",
            },
          },
        }
      : {
          content: INPUT_SKIPPED_TEXT,
          isError: true,
          display: {
            summary: { zh: "用户没有提供输入，直接发了消息", en: "User sent a message instead" },
          },
        };

const timeoutText = (key: string, ms: number) =>
  `Tool ${key} timed out after ${ms / 1000}s. The operation may or may not have completed; verify before retrying.`;
/**
 * The timeout of a call whose device was still starting (its instance being created or resumed,
 * or the device service being launched) and that had sent nothing to a device service: its
 * target was not reached. The start was stopped with the call, so a retry starts it again.
 */
export const deviceStartingTimeoutText = (key: string, ms: number) =>
  `Tool ${key} timed out after ${ms / 1000}s while the device was still starting (its sandbox or the device service), before the call sent anything to its target. The start was stopped with the call; a retry starts the device again, and if it times out the same way the tool's time limit is too short for this device's first start: tell the user.`;
const failedText = (key: string, errName: string) =>
  `Tool ${key} failed (${errName}). The operation may not have completed; check before retrying or try another approach.`;
const unknownToolText = (name: string, keys: string[], toolSearch: boolean) =>
  `Unknown tool "${name}". Available tools: ${keys.length === 0 ? "(none)" : keys.join(", ")}.` +
  (toolSearch ? " Use ToolSearch to load other tools." : "");
const unavailableText = (name: string, reason: string) =>
  `Tool "${name}" is unavailable: ${reason}.`;
/** With a per-call policy key (`Platform:<operation>`), the text names it. */
const deniedText = (key: string, policyKey?: string) =>
  policyKey === undefined || policyKey === key
    ? `Tool ${key} is denied by policy.`
    : `Tool ${key} is denied by policy for ${policyKey}.`;
/** Longest hook reason quoted in {@link hookDeniedText}. */
const HOOK_REASON_MAX = 500;
/**
 * A plugin policy hook denied the call (model-visible). `reason` is the sanitized deny reason, or the
 * generic sentence for a hook error / timeout; truncated to 500 characters.
 */
export const hookDeniedText = (plugin: string, reason: string): string =>
  `Tool call blocked by the "${plugin}" policy hook: ${clipText(reason, HOOK_REASON_MAX)}`;
const invalidFormText = (key: string, problems: string[]) =>
  `Tool ${key} returned an invalid input form: ${problems.join("; ")}.`;
const stateTooLargeText = (key: string) =>
  `Tool ${key} returned input state larger than ${MAX_INPUT_STATE_BYTES / 1024} KB.`;
const personalMissingText = (connectorName: string) =>
  `The user has not connected ${connectorName}. A connect card was shown; ask the user to connect, then retry.`;
/**
 * A connector lacking its org input (`needs_config`, plugin pages spec §5.2.1): `Credentials`
 * throws an org `CredentialMissing` before any credential is presented, so the call never opens.
 */
const ORG_MISSING_TEXT =
  "This connector needs to be configured by an organization admin before it can be used.";

// ---- 策略（判定见 policy.ts） ----

/** 需要人审批的请求（`ApprovalsService.request` 据此建审批记录）。 */
export interface AskRequest {
  toolKey: string;
  /** 所批准的工具定义指纹（「本会话 / 以后都允许」授权按它匹配）。 */
  specHash: string;
  /** 连接器工具的来源连接器；插件 / 内置工具为 null。 */
  connectorId: string | null;
  /** 指定处理人（发起人本人）；按角色升级时为 null。 */
  requestedFor: string | null;
  /** 按角色升级（R1）时所需的角色；否则为 null。 */
  approverRole: OrgRole | null;
  /** Which rule asked (display only, written to `approval_requested.policy`). */
  policy: ApprovalPolicySource;
  /** Organization policy rows that require a once-only human approval, regardless of source. */
  orgAskRevisions?: readonly OrgAskRevision[];
}

const sameOrgAsk = (
  a: readonly OrgAskRevision[] | undefined,
  b: readonly OrgAskRevision[] | undefined,
): boolean => canonicalJson(a ?? []) === canonicalJson(b ?? []);

class OrgToolPolicyChanged extends Error {}
class OrgToolDenied extends Error {}

/**
 * Which rule made a call need approval: role escalation, the agent's tool policy, the connector's
 * policy, a fixed ask (R3, `requiresUserInteraction`), an organization ceiling, or the tool's
 * own default.
 */
export type ApprovalPolicySource =
  | "agent"
  | "connector"
  | "member"
  | "default"
  | "role"
  | "org"
  | "fixed";

/**
 * `unavailable`：调用那一刻工具已不可用（连接器 / 工具不存在、停用、删除、待审核），值为事实原因；
 * 管线写「工具不可用」说明，而不是「策略拒绝」。
 */
export type PolicyDecision =
  | "allow"
  | "deny"
  | { ask: AskRequest }
  | { unavailable: string }
  /** 记住的授权把 `ask` 放行（按 allow 执行，审计记授权种类）。 */
  | { grant: GrantKind }
  /**
   * Refused without an approval: an unattended run in `fail` mode (scheduled tasks spec §7). The
   * text is the tool error; `missingGrant` is added to the task run's `missing_grants`.
   */
  | { refused: string; missingGrant?: string };

export interface PolicyContext {
  orgId: string;
  /** 对话发起人。 */
  accountId: string;
  agentId: string;
  conversationId: string;
  runId: string;
  /**
   * A sub-agent's call: its parent conversation, whose agent's current policies apply on top
   * (sub-agents spec §5.5).
   */
  parentConversationId?: string;
  /**
   * A sub-agent's call: the root conversation of its tree, where "approve for this conversation"
   * grants are stored and looked up (agent map spec §7), so every agent of the tree uses them.
   */
  rootConversationId?: string;
  /**
   * False when the sub-agent runs its parent conversation's agent (a template or general-purpose
   * child): the parent agent's policies were already read as its own, so no second read. Unset:
   * read and compare.
   */
  parentAgentDiffers?: boolean;
  /**
   * The call's per-call policy ({@link ResolvedTool.callPolicy} of the validated input), or
   * null / unset: policies, grants and approvals use the tool key.
   */
  callPolicy?: CallPolicy | null;
  /**
   * The automation run the run serves, unattended or trial (scheduled tasks spec §7); unset or
   * null: an attended run.
   */
  unattended?: UnattendedRun | null;
}

/** 管线第 3 阶段：策略判定。 */
export type DecidePolicy = (
  tool: ResolvedTool,
  agentDef: AgentDefinition,
  ctx: PolicyContext,
) => Promise<PolicyDecision>;

// ---- 管线 ----

/** The pipeline's test seams (`TOOL_PIPELINE_HOOKS`; the kernel never provides them). */
export interface ToolPipelineHooks {
  /**
   * Called after a tool returned and before its result is logged: throwing simulates a crash
   * between the execution and the record ("executed, result not recorded").
   */
  afterExecute?(runId: string, callId: string): Promise<void>;
  /** The policy decision; default {@link createDecidePolicy} (reads policies and grants live). */
  decidePolicy?: DecidePolicy;
}

/** What the model reads when a call allowed without asking cannot run that way any more. */
const SILENT_REFUSAL_TEXT: Record<"reloaded" | "revoked" | "unconfirmed", (key: string) => string> =
  {
    reloaded: (key) => `Tool ${key} was updated while this call was being prepared; call it again.`,
    revoked: (key) =>
      `Tool ${key} may no longer run without approval: the platform revoked that permission. Call it again to ask for approval.`,
    unconfirmed: (key) =>
      `Tool ${key} could not confirm its permission to run right now; retry the call in a few seconds.`,
  };

/** `tool_result.card`: an inline card under the call (display only). */
type ToolCard = {
  plugin: string;
  view: string;
  key?: string;
  /** Absent means `output`. */
  placement?: "pinned" | "process";
  /** Only with `placement: "pinned"`. */
  text?: string;
  /** Only with `placement: "pinned"`: the card's state (`UiView.badge`), for the process head. */
  badge?: string;
};

/** Optional provider: the pipeline's {@link ToolPipelineHooks} (tests). */
export const TOOL_PIPELINE_HOOKS = Symbol("TOOL_PIPELINE_HOOKS");

/** Review usage and hooks retain the same tree ancestry on both review routes. */
function reviewParentOf(parent: ToolStepContext["parent"]) {
  return parent === undefined
    ? {}
    : {
        parentRunId: parent.runId,
        ...(parent.budgetRunId !== undefined && { budgetRunId: parent.budgetRunId }),
        parent: {
          conversationId: parent.conversationId,
          runId: parent.runId,
          callId: parent.callId,
        },
      };
}

function resolvedPermissionInputHash(input: unknown, outsideSubject?: string): string {
  return permissionScopeHash(outsideSubject === undefined ? input : { input, outsideSubject });
}

/** What the pipeline calls through (the sub-agent dispatch is read at call time). */
interface PipelineDeps {
  readonly permissionOperations?: ReadonlySet<string>;
  /** The kernel-schema handle of the current context (its transaction, else the pool). */
  readonly db: KernelSchemaDb;
  readonly eventLog: EventLog;
  readonly registry: Pick<
    ToolRegistry,
    "forAgent" | "findEnabledConnector" | "handler" | "watcher"
  > &
    Partial<Pick<ToolRegistry, "silentRefusal">>;
  readonly credentials: Pick<Credentials, "injection" | "onUnauthorized">;
  /**
   * Issues the one-use references connector code gets instead of credentials; absent (hand-built
   * pipelines that pass none): a connection with credentials fails closed.
   */
  readonly connectorReferences: Pick<ConnectorReferences, "issue" | "revoke"> | undefined;
  readonly breaker: Pick<Breaker, "check" | "failure" | "success">;
  readonly outputs: Pick<ToolOutputs, "save" | "load">;
  /** 策略为 `ask` 时建审批；续跑时读该调用的审批结果。 A refused network host: a network ask. */
  readonly approvals: Pick<
    ApprovalsService,
    | "request"
    | "forCall"
    | "networkForCall"
    | "requestNetwork"
    | "requestLoopback"
    | "requestSiteAccess"
    | "commandForCall"
    | "requestCommand"
    | "requestSecureInput"
    | "secureInputForCall"
    | "decidePrivateAskAutomatically"
  >;
  /** 处理函数返回 `input_required` 时建输入请求；续跑时读该调用的各轮输入请求。 */
  readonly questions: Pick<QuestionsService, "ask" | "forCall">;
  readonly log: Logger;
  readonly hooks: ToolPipelineHooks | undefined;
  /**
   * Plugin hooks (`tool.preExecute` policy / observe after policy and approval, `tool.postExecute`
   * observe after the result). Only the chat pipeline has them; the eval replay uses
   * `RecordedToolPipeline`, which never runs hooks. Also needs `conversationKind: "chat"` (P-18).
   */
  readonly pluginHooks: HookRunner | undefined;
  /**
   * The effective deployment config of an extension for an org (layering spec A §6): a plugin
   * tool's handler gets it as `ToolCallContext.config`, and is not called when it is not valid.
   */
  readonly effective: Pick<EffectiveConfigs, "get">;
  /** The org's switches of single extension tools: a turned-off one is not called (spec A §7). */
  readonly switches: Pick<OrgToolSwitches, "isToolOff">;
  /**
   * Ids of an extension's `conversation.tool-result.card` contributions of any kind (view, embed
   * or component; read live, no alias): a plugin tool's `ToolResult.card` must name one of them,
   * otherwise it is dropped with a warning.
   */
  inlineViews(plugin: string): ReadonlySet<string>;
  /**
   * Ids of an extension's `conversation.panel` contributions (read live, no alias): a plugin
   * tool's `InputRequired.open` must name one of them, otherwise it is dropped with a warning.
   */
  panels(plugin: string): ReadonlySet<string>;
  /**
   * A connector reported mid-call that its tool list changed (MCP `notifications/tools/list_changed`):
   * the kernel schedules one drift check of that connector. A failure is logged by the caller.
   */
  onToolsChanged(orgId: string, connectorId: string): Promise<void>;
  /**
   * Dispatches the sub-agent of an `Agent` call (sub-agents spec §7.1; `dispatchSubagent`). Without
   * it, `Agent` calls reach the builtin's guard, which refuses them.
   */
  readonly subagents: { dispatch(a: DispatchArgs): Promise<DispatchOutcome> } | undefined;
  /**
   * `SendMessage` and `SubagentHandback` (agent map spec §4.2, §4.3; `SubagentMessages`). Without
   * it, their calls reach the builtins' guards, which refuse them.
   */
  readonly messages: Pick<SubagentMessages, "toChild" | "toParent"> | undefined;
  /**
   * The command review of a call the pipeline makes (auto mode spec §5.1, §5.4); absent (hand-built
   * pipelines): no call is reviewed. It never throws: any failure is an ask.
   */
  readonly review: CommandReview | undefined;
  /**
   * The facts a reviewed call's device has (mode, owner, workspace root); absent (hand-built
   * pipelines): no call is reviewed. Null facts (no device bound): the call is not reviewed.
   */
  readonly devices: Pick<ConversationDevices, "reviewFacts"> | undefined;
  /**
   * What a command's refused network hosts need (network ask-to-allow spec §6.2): the run tree's
   * network asks and the device's sandbox (its per-call host ceiling, and whether its provider
   * enforces an allowlist). Without them (hand-built test pipelines) a report only writes
   * `network_blocked`.
   */
  readonly network:
    | {
        /** `deviceId` scopes the run tree's asks to the device (ignored by an older provider). */
        grants: { runState(runId: string, deviceId?: string): Promise<NetworkRunState> };
        /** The device's sandbox (absent: no device-layer host is asked about). */
        sandbox?: Pick<SandboxService, "hostRefusal">;
      }
    | undefined;
}

/** The sub-agent dispatch the pipeline calls (`SubagentsService.dispatch`). */
export type SubagentDispatch = NonNullable<PipelineDeps["subagents"]>["dispatch"];

/** tools 节点处理一步工具调用所需的上下文。 */
export interface ToolStepContext {
  orgId: string;
  conversationId: string;
  runId: string;
  step: number;
  agentId: string;
  /** 运行所用的 agent 版本（审计链记录）。 */
  agentVersion: number;
  agent: AgentDefinition;
  /** The run's trigger account (personal credentials, the audit actor). */
  accountId: string;
  /**
   * The conversation's source (memory plugin spec §6.2): extension tools limited by
   * `spec.sources` are resolved with it, and plugin handlers receive it.
   */
  source: ConversationSource;
  /** The conversation's owner (`conversations.account_id`), given to plugin handlers. */
  ownerAccountId: string;
  /** The trigger account's current org role, given to plugin handlers. */
  role: OrgRole;
  /** run 的中止信号（用户中止 / 截止时间）。 */
  signal: AbortSignal;
  /** run 的截止时间（epoch 毫秒）；传给内置工具（沙箱命令据此收紧超时，Ruling M20）。 */
  deadline?: number;
  /** Hooks fire only for `chat` conversations. */
  conversationKind?: ConversationKindForHooks;
  /**
   * Set when the run is a sub-agent's: its builtin tools use the root conversation's sandbox
   * (spec §10.1, agent map spec §6), and it dispatches sub-agents only below `subagents.maxDepth`.
   */
  parent?: SubagentParent;
  /**
   * The automation run this run serves (scheduled tasks spec §7); filled by `runStep` once per
   * step from PG (`unattendedRunOf`), null when attended. Callers leave it unset.
   */
  unattended?: UnattendedRun | null;
}

/** tools 节点一步的结果：全部调用都有了结果，或某个调用需要等人处理（之后的调用留到续跑）。 */
export type ToolStepOutcome = { kind: "done" } | { kind: "suspended"; waitingFor: WaitingFor };

/**
 * The previous input round's result given to the handler on a resume (`ctx.resume`), with how the
 * round ended (`answered`, `woken` by a watcher, `expired`).
 */
export type ToolResume = {
  state: unknown;
  answer: FormAnswer | null;
  outcome: "answered" | "woken" | "expired";
};

/** 执行阶段的结果。 */
/**
 * Hosts a device service reported refused during a handler's call (the call scope, browser use
 * spec §7.1): the pipeline asks the device owner about them after the call.
 */
export interface ServiceBlocked {
  /** The device the call's `ctx.deviceAccess` calls resolved; null: the conversation's device. */
  deviceId: string | null;
  /** Each host once, with the most restrictive layer reported for it. */
  hosts: ServiceBlockedHost[];
  privateDestination?: { host: string; port: number; destination: string };
  /** The page the refusals came from, when the service said. */
  url: string | null;
  /**
   * The call's loopback refusal of an extension declaring `permissions.deviceAccess.loopbackPorts`
   * (`CallScope.blocked.loopback`): the service (`<extension>.<name>`), the host and the port. Its
   * host is in `hosts` too, as an address host. Absent: none.
   */
  loopback?: { serviceId: string; host: string; port: number };
}

export type ExecOutcome =
  /** 工具返回了结果（可能是工具自己报告的错误，或畸形结果，由渲染阶段处理）。 */
  | {
      kind: "result";
      result: unknown;
      blocked?: ServiceBlocked;
      review?: ReviewRecord;
      siteAccess?: ReportedSiteAccess;
    }
  /**
   * The handler needs the user's input (the form is not validated yet). `review` and `blocked`:
   * what the round collected before it asked ({@link withBlocked}), kept for the call's result.
   */
  | {
      kind: "input_required";
      form: InputForm;
      state: unknown;
      /** A plugin tool's `InputRequired.open`, unchecked (`openOf` checks it before asking). */
      open?: unknown;
      /** A plugin tool's `InputRequired.watch`, unchecked (`askInput` checks it). */
      watch?: unknown;
      blocked?: ServiceBlocked;
      review?: ReviewRecord;
    }
  /** 执行失败（超时、抛错、熔断、中止等），message 给模型看。 */
  | {
      kind: "error";
      message: string;
      blocked?: ServiceBlocked;
      review?: ReviewRecord;
      siteAccess?: ReportedSiteAccess;
    }
  /** 发起人未连接个人凭据：除错误结果外再写 `connection_required`。 */
  | {
      kind: "connection_required";
      connectorId: string;
      connectorName: string;
      connectorSlug: string;
      message: string;
      reconnect?: true;
    };

type ToolCall = { id: string; name: string; input: unknown };

/**
 * The tools the command review covers (auto mode spec §5.1): the shell and the file tools whose
 * writes may leave the workspace, and `GenerateImage` when it writes its images into the device
 * (`file_path`; image generation spec §5.3, reviewed as a `Write`). Any other tool call is not
 * reviewed (the review service answers `allow` for it too; the pipeline skips the facts read).
 */
const REVIEWED_TOOL_KEYS: ReadonlySet<string> = new Set(["Bash", "Write", "Edit", "GenerateImage"]);

/** Whether the review covers this call ({@link REVIEWED_TOOL_KEYS}; `GenerateImage` with a path). */
const isReviewedCall = (toolKey: string, input: unknown): boolean =>
  REVIEWED_TOOL_KEYS.has(toolKey) &&
  (toolKey !== "GenerateImage" || generateImagePaths(input).length > 0);

/** The paths a reviewed write writes: `file_path`, or every path of a `GenerateImage` call. */
const writePathsOf = (toolKey: string, input: unknown): string[] =>
  toolKey === "GenerateImage" ? generateImagePaths(input) : [textField(input, "file_path")];
/**
 * A call that needs reach beyond the working directory on a device whose permission support is
 * not verified: no approval could let admission run it, so nothing is offered.
 */
export const PERMISSION_SUPPORT_UNVERIFIED_TEXT =
  "This call needs access outside the working directory, but this device's permission support is not verified yet, so only paths inside the working directory work now. Keep the call inside the working directory, or retry once the device is ready.";
/**
 * The managed builtins whose review depends on the device's facts (a proposed reach or a
 * sensitive command): their first call starts the device before it is reviewed. The others start
 * it only when they run (a Skill without scripts never does).
 */
const REVIEWED_ON_FACTS: ReadonlySet<string> = new Set([
  BUILTIN.Bash,
  BUILTIN.Read,
  BUILTIN.Write,
  BUILTIN.Edit,
  BUILTIN.GenerateImage,
]);
/** The refusals of a permission review that end the call (fail closed), not the run. */
const FAIL_CLOSED_CODES: ReadonlySet<string> = new Set([
  "forbidden",
  "conflict",
  "conversation.not_found",
  "device.unavailable",
]);
/** What the model gets when the permission check of its call refused (fail closed). */
export const permissionCheckFailedText = (why: string): string =>
  `The permission check for this call could not be completed (${why.replace(/\.$/, "")}), so it did not run. Retry the call once; if it fails again, ask the user to check the conversation's permission profile or to approve the call again.`;
/** The builtins whose device entry is the managed operation route. */
const MANAGED_OPERATION_TOOLS: ReadonlySet<string> = new Set([
  BUILTIN.Bash,
  BUILTIN.Read,
  BUILTIN.Write,
  BUILTIN.Edit,
  BUILTIN.Glob,
  BUILTIN.Grep,
  BUILTIN.Deliver,
  BUILTIN.FetchAttachment,
  BUILTIN.Skill,
  BUILTIN.GenerateImage,
]);
/**
 * Whether a managed builtin's call enters the device: every call of the device tools, a
 * `GenerateImage` call only with `file_path` (one without writes nothing into the device, so it
 * takes neither the device-owner guard nor the permission review: image generation spec §5.3),
 * and a `Read` only with `file_path` (a `file_id` read comes from the object store: vision-read
 * design §1.1).
 */
const entersDevice = (toolKey: string, input: unknown): boolean => {
  if (toolKey === BUILTIN.Read) {
    return typeof (input as { file_path?: unknown } | null)?.file_path === "string";
  }
  return toolKey !== BUILTIN.GenerateImage || generateImagePaths(input).length > 0;
};

/**
 * What the review holds, for the texts and the ask's detail: a shell command, a file read (a read
 * tool's crossing asks to read, never to write) or a file write.
 */
const reviewKindOf = (toolKey: string): ReviewKind =>
  toolKey === BUILTIN.Bash
    ? "command"
    : toolKey === BUILTIN.Read || toolKey === BUILTIN.Glob || toolKey === BUILTIN.Grep
      ? "read"
      : "write";

/** What the review stage found for one call (auto mode spec §5.4). */
type ReviewOutcome =
  /** Run the call; `review` is recorded on its result when the review ran. */
  | {
      kind: "continue";
      review?: ReviewRecord | undefined;
      commandAsk?: ApprovalRecord;
      outsideSubject?: string;
      outsideExec?: OutsideSandboxExec;
      /** The working root the review judged the call against: the tool runs there. */
      workingRoot?: string | undefined;
      /**
       * The root the review judged the call against, always (the workspace in free mode too; B-18):
       * the managed route refuses as stale when the held device context names another root.
       */
      reviewedAgainst?: string | undefined;
      /** A restricted `Bash` call's escalation state, for the tool's sandbox hints. */
      sandboxEscalation?: "available" | "escalated" | undefined;
      /** Why a restricted `Bash` call could not run outside the sandbox here, for those hints. */
      sandboxEscalationRefusal?: string | undefined;
      projectWriteRefusal?: BuiltinCallContext["projectWriteRefusal"];
    }
  /** The run waits on the call's `command` approval. */
  | { kind: "wait"; wait: WaitingFor }
  /** The call ends now with this model-visible error result and its review record. */
  | { kind: "result"; content: string; review: ReviewRecord };

/**
 * The working root a reviewed call carries to its tool: a project root only. In free mode the
 * reviewed root is the recorded workspace, which may be stale; the tool then maps it to the held
 * instance's own workspace as it always has.
 */
const carriedRoot = (facts: {
  workspace: string | undefined;
  workingRoot: string | undefined;
}): string | undefined =>
  facts.workingRoot !== undefined && facts.workingRoot !== facts.workspace
    ? facts.workingRoot
    : undefined;

/** The review record of an allowed call. */
const allowRecord = (v: ReviewVerdict): ReviewRecord => ({
  decision: "allow",
  by: v.by,
  rule: v.rule,
  reason: v.reason,
});

/** The review record of a denied call (the rule table's, the classifier's or a person's). */
const denyRecord = (by: ReviewRecord["by"], rule: string | null, reason: string): ReviewRecord => ({
  decision: "deny",
  by,
  rule,
  reason,
});

/** A string field of a validated tool input, or "" (never another type). */
const textField = (input: unknown, field: string): string => {
  const v = (input as Record<string, unknown> | null)?.[field];
  return typeof v === "string" ? v : "";
};

/**
 * 审计链（spec 3.6 R6）里「凭什么放行」：在审批下执行（审批 id、批准人、范围）、记住的授权放行、或策略本身放行。
 * 续跑时「有开始无结果」的调用若没有已批准的审批，当时的放行依据已无从得知，不记（不猜）。
 */
type Authorization =
  | { approvalId: string; approvedByAccountId: string | null; scope: ApprovalScope | null }
  | { grant: GrantKind }
  | { policy: "allow" }
  /** The profile step decided the ask (R2): Auto or the review model; `decisionSeq` is its event. */
  | {
      decisionSource: AskDecisionSource;
      profileRevision: number;
      decisionSeq: number;
    };

/** Who decided an ask addressed to the person without asking them (profiles govern every approval). */
type AskDecisionSource = "review-model" | "full-access";

/** What the profile step found for one ask (R1-R3). */
type ProfileStepOutcome =
  /** Run under this automatic decision. */
  | {
      kind: "allow";
      decision: {
        source: AskDecisionSource;
        revision: number;
        seq: number;
        fileSha256?: string;
      };
    }
  /** The review model declined: the call ends with its reason. */
  | { kind: "deny"; reason: string }
  /** The person decides: the step did not apply, or (`unsure`) the review could not decide. */
  | { kind: "ask"; unsure: boolean };

/**
 * The binding of an automatic decision (R2): the first 16 hex chars of the sha256 of the policy
 * key, the definition and the raw input, as an approval binds them.
 */
const askBindingHash = (policyKey: string, specHash: string, rawInput: unknown): string =>
  sha256Hex(canonicalJson([policyKey, specHash, rawInput ?? {}])).slice(0, 16);

/** A recorded `tool_ask_decided` event. */
type AskDecidedEvent = Extract<ConversationEvent, { type: "tool_ask_decided" }>;

/** The profile step's outcome from a recorded automatic decision. */
const askDecisionOf = (event: AskDecidedEvent): ProfileStepOutcome => {
  const p = event.payload;
  return p.outcome === "deny"
    ? { kind: "deny", reason: p.reason }
    : {
        kind: "allow",
        decision: {
          source: p.decisionSource,
          revision: p.profileRevision,
          seq: event.seq,
          ...(p.fileSha256 !== undefined && { fileSha256: p.fileSha256 }),
        },
      };
};

/** `tool.called` 审计的附加信息：传入即表示工具确实执行过（durationMs 为 null = 耗时未知）。 */
interface CallAudit {
  durationMs: number | null;
  connectorId: string | null;
  authorization?: Authorization;
  /** More audit rows of the call, written once with its `tool.called`. */
  audits?: AuditEntry[];
}

/**
 * `device.private_host_accessed` rows of one call: one per host its report says it reached on a
 * device with an owner (the call is the operation).
 */
function privateAccessAudits(
  ctx: Pick<ToolStepContext, "accountId" | "orgId" | "conversationId" | "runId">,
  callId: string,
  deviceId: string,
  hosts: readonly string[],
): AuditEntry[] {
  return [...new Set(hosts)].sort().map((host) => ({
    actorAccountId: ctx.accountId,
    orgId: ctx.orgId,
    action: "device.private_host_accessed",
    target: deviceId,
    detail: { deviceId, host, conversationId: ctx.conversationId, runId: ctx.runId, callId },
  }));
}

const approvalAuthorization = (a: ApprovalRecord): Authorization => ({
  approvalId: a.id,
  approvedByAccountId: a.decidedBy,
  scope: a.scope,
});

/**
 * 幂等键（brief 约定）。同一调用因请求用户输入而被再次调用时，第 n（≥ 2）次调用的开始事件带轮次后缀。
 */
const idem = {
  started: (runId: string, callId: string, attempt = 1) =>
    attempt === 1
      ? `tool_started:${runId}:${callId}`
      : `tool_started:${runId}:${callId}:${attempt}`,
  result: (runId: string, callId: string) => `tool_result:${runId}:${callId}`,
  connection: (runId: string, callId: string) => `connection_required:${runId}:${callId}`,
  hookDenied: (runId: string, callId: string) => `hook_denied:${runId}:${callId}`,
};

/**
 * `ToolCallContext.idempotencyKey`: one logical call's key (a call id is unique only within its
 * run), the same for every `InputRequired` round of the call.
 */
/**
 * The SDK context fields of an extension tool's call (memory plugin spec §6.2: `accountId` stays
 * the trigger account), shared by the pipeline's handler call and a watched wait's watcher call
 * (browser long waits spec §5.3), so a watcher sees the call exactly as its handler did.
 */
export function extensionCallContext(f: {
  orgId: string;
  accountId: string;
  agentId: string;
  conversationId: string;
  rootConversationId: string;
  runId: string;
  callId: string;
  source: ConversationSource;
  ownerAccountId: string;
  role: OrgRole;
}): Omit<ToolCallContext, "signal" | "resume" | "config"> & {
  idempotencyKey: string;
  source: ConversationSource;
  ownerAccountId: string;
  role: OrgRole;
} {
  return {
    orgId: f.orgId,
    accountId: f.accountId,
    agentId: f.agentId,
    conversationId: f.conversationId,
    rootConversationId: f.rootConversationId,
    callId: f.callId,
    idempotencyKey: toolIdempotencyKey(f.conversationId, f.runId, f.callId),
    source: f.source,
    ownerAccountId: f.ownerAccountId,
    role: f.role,
  };
}

/** What {@link extensionCallGate} decided. */
export type ExtensionCallGate =
  | { ok: true; config: unknown }
  /**
   * Refused: `message` is the model's text; `transient` when the extension is only not loaded on
   * this replica (a rolling upgrade, reconcile lag), not refused in the org.
   */
  | { ok: false; message: string; transient: boolean };

/**
 * The pre-call gate of an extension tool's call, one function for the pipeline's handler call and
 * a watched wait's watcher call (browser long waits spec §5.3, R17): the org's single-tool switch
 * not off, the extension loaded on this replica and its effective config for the org valid
 * (`needsConfig` otherwise), and the extension still enabled in the org after tool resolution.
 */
export async function extensionCallGate(
  deps: {
    switches: Pick<OrgToolSwitches, "isToolOff">;
    effective: Pick<EffectiveConfigs, "get">;
  },
  orgId: string,
  toolKey: string,
  source: { plugin: string; name: string },
  opts: { checkEnabled: (orgId: string, plugin: string) => Promise<boolean> },
): Promise<ExtensionCallGate> {
  if (!(await opts.checkEnabled(orgId, source.plugin))) {
    return {
      ok: false,
      message: unavailableText(toolKey, "its plugin is not enabled in this organization"),
      transient: false,
    };
  }
  // turned off in the org since the step resolved its tools (spec A §7)
  if (await deps.switches.isToolOff(orgId, source.plugin, source.name))
    return { ok: false, message: `${toolTurnedOffReason(toolKey)}.`, transient: false };
  const effective = await deps.effective.get(orgId, source.plugin);
  if (!effective.ok) {
    // unloaded or disabled since the step resolved its tools: the documented unloaded error
    if (effective.notRunning)
      return { ok: false, message: PLUGIN_UNLOADED_TOOL_ERROR, transient: true };
    return {
      ok: false,
      message: unavailableText(toolKey, NEEDS_CONFIG_REASON),
      transient: false,
    };
  }
  return { ok: true, config: effective.config };
}

export const toolIdempotencyKey = (conversationId: string, runId: string, callId: string): string =>
  sha256Hex(`capybara:tool-call:${conversationId}:${runId}:${callId}`);

/** 同一调用最多连续请求用户输入的次数。 */
const MAX_INPUT_ROUNDS = 3;
/** 输入请求 state 的上限（JSON 序列化后的字节数）。 */
const MAX_INPUT_STATE_BYTES = 16 * 1024;

/** 关闭会话时最多等待的时间（连接器 close 卡住不拖住运行）。 */
const CLOSE_WAIT_MS = 5_000;

const errName = (e: unknown): string =>
  e instanceof Error && typeof e.name === "string" && e.name !== "" ? e.name : "Error";

const isInputRequired = (v: unknown): v is InputRequired =>
  typeof v === "object" && v !== null && (v as { kind?: unknown }).kind === "input_required";

/**
 * 内置工具结果里的 `loadedTools`（见 `BuiltinResult`）：只保留本步可用、非内置的工具 key，去重、保持顺序。
 */
function loadedFrom(result: unknown, tools: readonly ResolvedTool[]): string[] {
  const raw = (result as { loadedTools?: unknown } | null)?.loadedTools;
  if (!Array.isArray(raw)) return [];
  const known = new Set(tools.filter((t) => !isAlwaysLoaded(t.key)).map((t) => t.key));
  return [...new Set(raw.filter((k): k is string => typeof k === "string" && known.has(k)))];
}

/** A builtin result's `media` (see `BuiltinResult`): a non-empty array, else nothing. */
function mediaFrom(result: unknown): ToolResultMedia[] | undefined {
  const raw = (result as { media?: unknown } | null)?.media;
  return Array.isArray(raw) && raw.length > 0 ? (raw as ToolResultMedia[]) : undefined;
}

class Stopped extends Error {}

/** 在工具结果末尾附上说明（如被拒绝的 elicitation）；结果不是 `{ content: [] }` 形状时原样返回。 */
function withNotes(result: unknown, notes: readonly string[]): unknown {
  if (notes.length === 0) return result;
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return result;
  return {
    ...(result as object),
    content: [...content, ...notes.map((text) => ({ type: "text", text }))],
  };
}

type Resolved = AgentTools;

/** A network ask's kept display fields, written with its result when the ask settles. */
export const keptExtras = (kept: NetworkAskDetail["result"] | undefined) => ({
  ...(kept?.outputId !== undefined && { outputId: kept.outputId }),
  ...(kept?.contentTypes !== undefined && { contentTypes: kept.contentTypes }),
  ...(kept?.display !== undefined && { display: kept.display }),
  ...(kept?.view !== undefined && { view: kept.view }),
  ...(kept?.media !== undefined && { media: kept.media }),
});

/**
 * The outcome with what the call's scope collected: the hosts a device service reported refused
 * and the review record of a device service launch; unchanged when nothing was reported.
 */
function withBlocked<
  O extends Extract<ExecOutcome, { kind: "result" | "error" | "input_required" }>,
>(outcome: O, scope: CallScope | undefined): O;
function withBlocked(outcome: ExecOutcome, scope: CallScope | undefined): ExecOutcome;
function withBlocked(outcome: ExecOutcome, scope: CallScope | undefined): ExecOutcome {
  if (outcome.kind === "connection_required") return outcome;
  const blocked = scope?.blocked;
  const review = scope?.review ?? null;
  return {
    ...outcome,
    ...(blocked != null &&
      blocked.hosts.size > 0 && {
        blocked: {
          deviceId: blocked.deviceId,
          hosts: [...blocked.hosts].map(([host, layer]) => ({ host, layer })),
          url: blocked.url,
          ...(blocked.privateDestination && { privateDestination: blocked.privateDestination }),
          ...(blocked.loopback !== null && { loopback: { ...blocked.loopback } }),
        },
      }),
    // a device service launch's review (ctx.deviceAccess), recorded with the call's result
    ...(review !== null && { review }),
    ...((outcome.kind === "result" || outcome.kind === "error") &&
      scope?.siteAccess != null && { siteAccess: scope.siteAccess }),
  };
}

/**
 * What a call's earlier input rounds carried for its result ({@link QuestionCarried}): the latest
 * launch review, and every refused host (the latest device and page) in one report.
 */
function carriedOf(rounds: readonly QuestionRecord[]): QuestionCarried {
  let review: ReviewRecord | undefined;
  let blocked: ServiceBlocked | undefined;
  for (const r of rounds) {
    if (r.carried?.review !== undefined) review = r.carried.review;
    const b = r.carried?.blocked;
    if (b !== undefined) blocked = mergeBlocked(blocked, b);
  }
  return {
    ...(review !== undefined && { review }),
    ...(blocked !== undefined && { blocked }),
  };
}

/**
 * Two refused-host reports of one call as one: the hosts of both (a host in both keeps the more
 * restrictive layer), the later device and page. A malformed host entry (a record written by
 * another kernel version) is dropped.
 */
function mergeBlocked(a: ServiceBlocked | undefined, b: ServiceBlocked): ServiceBlocked {
  const loopback = validLoopback(b.loopback) ?? validLoopback(a?.loopback);
  return {
    deviceId: b.deviceId ?? a?.deviceId ?? null,
    hosts: mergeServiceHosts(validServiceHosts(a?.hosts), validServiceHosts(b.hosts)),
    url: b.url ?? a?.url ?? null,
    ...(b.privateDestination
      ? { privateDestination: b.privateDestination }
      : a?.privateDestination &&
        a.deviceId === b.deviceId && { privateDestination: a.privateDestination }),
    ...(loopback !== undefined && { loopback }),
  };
}

/** A well-formed loopback refusal ({@link ServiceBlocked.loopback}); a malformed one is dropped. */
function validLoopback(l: unknown): ServiceBlocked["loopback"] {
  const v = l as ServiceBlocked["loopback"] | null | undefined;
  return v != null &&
    typeof v.serviceId === "string" &&
    typeof v.host === "string" &&
    Number.isInteger(v.port) &&
    v.port >= 1 &&
    v.port <= 65535
    ? { serviceId: v.serviceId, host: v.host, port: v.port }
    : undefined;
}

/** The well-formed entries of a refused-host list ({@link ServiceBlocked.hosts}). */
function validServiceHosts(hosts: unknown): ServiceBlockedHost[] {
  if (!Array.isArray(hosts)) return [];
  return hosts.filter(
    (h): h is ServiceBlockedHost =>
      typeof h === "object" &&
      h !== null &&
      typeof (h as ServiceBlockedHost).host === "string" &&
      (h as ServiceBlockedHost).host !== "" &&
      ["device", "org", "address", "unknown"].includes((h as ServiceBlockedHost).layer),
  );
}

/**
 * The outcome with what earlier input rounds carried: their launch review when this round
 * reviewed none, their refused hosts merged before this round's.
 */
function withCarried(outcome: ExecOutcome, carried: QuestionCarried): ExecOutcome {
  if (outcome.kind === "connection_required") return outcome;
  if (carried.review === undefined && carried.blocked === undefined) return outcome;
  const blocked =
    carried.blocked === undefined
      ? outcome.blocked
      : outcome.blocked === undefined
        ? carried.blocked
        : mergeBlocked(carried.blocked, outcome.blocked);
  const review = outcome.review ?? carried.review;
  return {
    ...outcome,
    ...(blocked !== undefined && { blocked }),
    ...(review !== undefined && { review }),
  };
}

/** A pre-cutover worker could retry an approved public service call. Follow only an
 * existing start event. This marker cannot advance input rounds or authorize dispatch. */
function historicalPublicRetryAfter(ask: ApprovalRecord | null): number | null {
  const d = ask?.detail;
  return ask?.status === "approved" &&
    ask.scope === "always" &&
    d?.kind === "service" &&
    d.class !== "private" &&
    d.appliesAt === "next-command"
    ? d.attempt
    : null;
}

/** Only a confirmed private Browser decision authorizes another service attempt. */
function serviceRerunAfter(ask: ApprovalRecord | null): number | null {
  const d = ask?.detail;
  if (ask?.status !== "approved" || d?.kind !== "service") return null;
  if (d.class !== "private" || !d.sessionConfirmed || d.service !== "browser") return null;
  if (ask.scope !== "always" && ask.scope !== "once") return null;
  if (d.appliesAt !== "next-command") return null;
  return d.attempt;
}

/**
 * The attempt of an approved loopback port ask: the call runs again after it whatever became of
 * the grant (the approval is the person's decision; a grant the panel made first, or one that
 * ended since, leaves the re-run to meet the port as it is and report it).
 */
function loopbackAskRerunAfter(ask: ApprovalRecord | null): number | null {
  const d = ask?.detail;
  return ask?.status === "approved" && d?.kind === "loopback" ? d.attempt : null;
}

interface SiteRerun {
  attempt: number;
  toolSpecHash: string;
  callInputHash: string;
  deviceId: string;
  approval: SiteAccessApproval;
  binding?: PermissionCallBinding;
}

function approvedSiteAsk(ask: ApprovalRecord | null): SiteRerun | null {
  const detail = ask?.detail;
  if (ask?.status !== "approved" || detail?.kind !== "site") return null;
  return {
    attempt: detail.attempt,
    toolSpecHash: detail.toolSpecHash,
    callInputHash: detail.callInputHash,
    deviceId: detail.deviceId,
    approval: {
      action: detail.action,
      origin: detail.origin,
      detailSha256: siteAccessDetailHash(detail.detail),
      source: "human",
    },
  };
}

const siteReviewIdemKey = (runId: string, callId: string): string =>
  `permission_reviewed:site_access:${runId}:${callId}`;

/**
 * Every attempt after which the call ran again: a device service's approved network ask
 * ({@link serviceRerunAfter}), an approved loopback port ask ({@link loopbackAskRerunAfter}), or
 * the call's live loopback port grant (Full access or the review model granted the port to the
 * attempt that was refused it).
 */
/** The idempotency key of the `permission_reviewed` event tying a ready-grant rerun to a call. */
const loopbackReadyRerunIdemKey = (runId: string, callId: string): string =>
  `permission_reviewed:loopback_ready:${runId}:${callId}`;

function rerunPoints(
  ask: ApprovalRecord | null,
  grant: LoopbackGrantRow | null,
  readyRerun: number | null = null,
  site: SiteRerun | null = null,
): Set<number> {
  const points = [
    serviceRerunAfter(ask),
    loopbackAskRerunAfter(ask),
    grant?.attempt ?? null,
    readyRerun,
    site?.attempt ?? null,
  ];
  return new Set(points.filter((p): p is number => p !== null));
}

/** An ask whose approval runs the call again: it belongs to the attempt that asked. */
const asksPerAttempt = (ask: ApprovalRecord): boolean =>
  ask.detail?.kind === "service" || ask.detail?.kind === "loopback" || ask.detail?.kind === "site";

/** A builtin result's kernel-internal network report (see `BuiltinResult.networkReport`). */
function networkReportOf(
  result: unknown,
): { deviceId: string; blocked: ReportedHost[]; privateAccess: string[] } | undefined {
  const r = (result as { networkReport?: unknown } | null)?.networkReport as
    | { deviceId?: unknown; blocked?: unknown; privateAccess?: unknown }
    | undefined;
  if (r === undefined || typeof r.deviceId !== "string" || !Array.isArray(r.blocked)) {
    return undefined;
  }
  const blocked = r.blocked.filter(
    (b): b is ReportedHost =>
      typeof b === "object" &&
      b !== null &&
      typeof (b as ReportedHost).host === "string" &&
      typeof (b as ReportedHost).port === "number" &&
      ["device", "org", "address", "unknown", "private"].includes((b as ReportedHost).layer),
  );
  const privateAccess = Array.isArray(r.privateAccess)
    ? r.privateAccess.filter((h): h is string => typeof h === "string")
    : [];
  return blocked.length === 0 && privateAccess.length === 0
    ? undefined
    : { deviceId: r.deviceId, blocked, privateAccess };
}

/** A builtin result's kernel-internal sandbox denial line (`BuiltinResult.networkReport.denialHint`). */
function denialHintOf(result: unknown): DenialHint | undefined {
  const h = (result as { networkReport?: { denialHint?: unknown } } | null)?.networkReport
    ?.denialHint as { full?: unknown; afterAddressFact?: unknown } | undefined;
  if (h === undefined || typeof h.full !== "string" || typeof h.afterAddressFact !== "string") {
    return undefined;
  }
  return { full: h.full, afterAddressFact: h.afterAddressFact };
}

/**
 * A kernel-internal device code (see `BuiltinResult.loginCode` and `KeptToolResult.loginCode`):
 * the shape is checked again here so a malformed value never reaches the log (the event schema
 * would throw).
 */
function validLoginCode(v: unknown): { url: string; code: string } | undefined {
  const r = v as { url?: unknown; code?: unknown } | null | undefined;
  if (
    r == null ||
    typeof r.url !== "string" ||
    typeof r.code !== "string" ||
    r.url !== GITHUB_DEVICE_LOGIN_URL ||
    !DEVICE_CODE_PATTERN.test(r.code)
  ) {
    return undefined;
  }
  return { url: r.url, code: r.code };
}

/** A builtin result's kernel-internal device code (`{ loginCode: { url, code } }`). */
function loginCodeOf(result: unknown): { url: string; code: string } | undefined {
  return validLoginCode((result as { loginCode?: unknown } | null)?.loginCode);
}

/**
 * The display-only `device_code` event of the call whose output carried the code (auto mode spec
 * §6, P-D13). The key is per (run, call), so a retry of that call appends it once; a different
 * call with the same code is deduplicated by value (`EventLog.deviceCodeShown`).
 */
function deviceCodeEvent(
  runId: string,
  step: number,
  callId: string,
  code: { url: string; code: string },
): AppendEvent {
  return {
    type: "device_code",
    runId,
    idemKey: deviceCodeIdemKey(runId, callId),
    payload: { step, callId, ...code },
  };
}

/** 审批的等待时长（小时，四舍五入，至少 1）。 */
const approvalHours = (a: ApprovalRecord): number =>
  Math.max(
    1,
    Math.round((new Date(a.expiresAt).getTime() - new Date(a.createdAt).getTime()) / 3_600_000),
  );

const approvalWait = (a: ApprovalRecord): WaitingFor => ({
  kind: "approval",
  id: a.id,
  expiresAt: a.expiresAt,
});
const inputWait = (q: QuestionRecord): WaitingFor => ({
  kind: "input",
  id: q.id,
  expiresAt: q.expiresAt,
});

/**
 * 工具执行管线（spec 5.4 / 6.2）：每个阶段是独立函数——
 * `resolveOutputRefs` → `validateInput` → `decidePolicy` → `execute`（超时、熔断）→ `renderResult` / `spillIfLarge`
 * → 写 `tool_result` 与审计。
 *
 * 有副作用不盲目重跑（spec 4.3）：执行前写 `tool_call_started`；续跑时「有开始无结果」的调用记为结果未知，不再执行。
 */
@Injectable()
export class ToolPipeline {
  private readonly decide: DecidePolicy;
  private readonly deps: PipelineDeps;

  constructor(
    @Inject(KernelDb) kdb: KernelDb,
    @Inject(EventLog) eventLog: EventLog,
    /** The `Agent` tool's sub-agent dispatch; absent (tests): `Agent` calls are refused. */
    @Inject(SubagentsService) subagents: Pick<SubagentsService, "dispatch"> | undefined,
    /** The message tools between agents; absent (tests): their calls are refused. */
    @Inject(SubagentMessages) messages: Pick<SubagentMessages, "toChild" | "toParent"> | undefined,
    @Inject(ToolRegistry) registry: Pick<
      ToolRegistry,
      "forAgent" | "findEnabledConnector" | "handler" | "watcher" | "silentRefusal"
    >,
    @Inject(Credentials) credentials: Pick<Credentials, "injection" | "onUnauthorized">,
    @Inject(Breaker) breaker: Pick<Breaker, "check" | "failure" | "success">,
    @Inject(ToolOutputs) outputs: Pick<ToolOutputs, "save" | "load">,
    @Inject(ApprovalsService)
    approvals: Pick<
      ApprovalsService,
      | "request"
      | "forCall"
      | "networkForCall"
      | "requestNetwork"
      | "requestLoopback"
      | "requestSiteAccess"
      | "commandForCall"
      | "requestCommand"
      | "requestSecureInput"
      | "secureInputForCall"
      | "decidePrivateAskAutomatically"
    >,
    @Inject(QuestionsService) questions: Pick<QuestionsService, "ask" | "forCall">,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) log: Logger & Partial<Pick<KernelLogger, "debug">>,
    /** Plugin hooks and inline ui contributions; absent (tests): no hooks, cards dropped. */
    @Inject(ExtensionHost) host: Pick<ExtensionHost, "hooks" | "current"> | undefined,
    @Inject(ToolDrift) drift: Pick<ToolDrift, "onToolsChanged"> | undefined,
    @Inject(EffectiveConfigs) effective: Pick<EffectiveConfigs, "get">,
    @Inject(OrgToolSwitches) switches: Pick<OrgToolSwitches, "isToolOff">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Optional() @Inject(TOOL_PIPELINE_HOOKS) hooks?: ToolPipelineHooks,
    @Optional()
    @Inject(NetworkGrants)
    networkGrants?: { runState(runId: string, deviceId?: string): Promise<NetworkRunState> },
    /** The command review (auto mode spec §5.4); absent in hand-built pipelines. */
    @Optional() @Inject(CommandReviewService) review?: CommandReview,
    /** The reviewed call's device facts; absent in hand-built pipelines. */
    @Optional()
    @Inject(ConversationDevices)
    devices?: Pick<ConversationDevices, "reviewFacts">,
    @Optional()
    @Inject(SandboxOperationAuthority)
    private readonly permissionAuthority?: SandboxOperationAuthority,
    @Optional()
    @Inject(PermissionCallGrants)
    private readonly permissionGrants?: PermissionCallGrants,
    /** Full access auto-grants, recorded exactly once (absent in hand-built pipelines). */
    @Optional()
    @Inject(PermissionAutoGrants)
    private readonly autoGrants?: PermissionAutoGrants,
    @Optional()
    @Inject(PermissionAuthorityLock)
    private readonly permissionLocks?: PermissionAuthorityLock,
    /** Starts a cloud device before its first managed call is reviewed (absent: never). */
    @Optional()
    @Inject(SandboxService)
    private readonly sandboxes?: Pick<
      SandboxService,
      "ensureRunning" | "hostRefusal" | "nearestGitRoots"
    > &
      Partial<Pick<SandboxService, "recoverCommand">>,
    /**
     * The profile of an ask addressed to the conversation's person (profiles govern every
     * approval, R1); absent with {@link toolReview} (hand-built pipelines): every ask asks.
     */
    @Optional()
    @Inject(ConversationApprovalProfile)
    private readonly approvalProfile?: Pick<ConversationApprovalProfile, "resolve"> &
      Partial<Pick<ConversationApprovalProfile, "canAdmitRecorded">>,
    /** The review model's judgment of an ask under Approve for me (R3); absent: every ask asks. */
    @Optional()
    @Inject(ToolAskReview)
    private readonly toolReview?: ToolAskReviewer,
    /**
     * Stores the images a tool result carries as `read` copies of the calling conversation (tool
     * result images design §2); absent (hand-built pipelines): images are named as not stored.
     */
    @Optional()
    @Inject(AttachmentsService)
    private readonly resultImages?: Pick<AttachmentsService, "storeRead">,
    /**
     * A device service's loopback port grants (browser loopback port grants); absent (hand-built
     * pipelines): a loopback refusal keeps the address note.
     */
    @Optional()
    @Inject(LoopbackGrants)
    private readonly loopbackGrants?: Pick<LoopbackGrants, "grantIn" | "forCall" | "liveForRoot">,
    /** The device's sandbox and its provider's support a loopback grant is checked against. */
    @Optional()
    @Inject(PermissionFacts)
    private readonly permissionFacts?: Pick<PermissionFacts, "deviceSandboxFacts">,
    @Optional()
    @Inject(DeviceSiteGrants)
    private readonly siteGrants?: DeviceSiteGrants,
    @Optional()
    @Inject(ExtensionRegistry)
    private readonly extensions?: Pick<ExtensionRegistry, "current">,
    @Optional()
    @Inject(ReplicaStatusStore)
    private readonly replicas?: Pick<ReplicaStatusStore, "isolationRefusesKey">,
    /** Connector credential references; absent (hand-built pipelines): credentials fail closed. */
    @Optional()
    @Inject(ConnectorReferences)
    connectorReferences?: Pick<ConnectorReferences, "issue" | "revoke">,
  ) {
    this.deps = {
      // the builtins that enter a device on the managed operation route (common.ts
      // `inToolSandbox`, `inSandboxPreparation`): their review is the permission review, whose
      // approvals issue the exact call grants admission reads
      permissionOperations: MANAGED_OPERATION_TOOLS,
      get db() {
        return kdb.db;
      },
      eventLog,
      registry,
      credentials,
      connectorReferences,
      breaker,
      outputs,
      approvals,
      questions,
      log,
      hooks,
      get pluginHooks() {
        return host?.hooks;
      },
      effective,
      switches,
      inlineViews: (plugin) =>
        new Set(
          (host?.current(plugin)?.ui ?? [])
            .filter((r) => r.slot.id === "conversation.tool-result.card")
            .map((r) => r.contribution.id),
        ),
      panels: (plugin) =>
        new Set(
          (host?.current(plugin)?.ui ?? [])
            .filter((r) => r.slot.id === "conversation.panel")
            .map((r) => r.contribution.id),
        ),
      onToolsChanged: async (orgId, connectorId) => {
        await drift?.onToolsChanged(orgId, connectorId);
      },
      get subagents() {
        return subagents ? { dispatch: (a: DispatchArgs) => subagents.dispatch(a) } : undefined;
      },
      messages,
      review,
      devices,
      network: networkGrants
        ? {
            grants: networkGrants,
            ...(this.sandboxes !== undefined && { sandbox: this.sandboxes }),
          }
        : undefined,
    };
    const decide = hooks?.decidePolicy;
    // the default policy reads live, on the context's handle
    this.decide = decide ?? ((tool, def, c) => createDecidePolicy(kdb.db)(tool, def, c));
  }

  @Transactional()
  private async recordMissingGrant(taskRunId: string, key: string): Promise<void> {
    await appendMissingGrant(this.deps.db, taskRunId, key);
  }

  /**
   * tools 节点：按顺序处理本步 assistant 消息里的全部 `tool_call`，每个调用都以一条 `tool_result` 结束
   * （之后才回到 prepare 构建下一次请求，保持「已记录调用、未记录结果之间不构建请求」的不变式）。
   * 已有结果 → 跳过；有开始无结果 → 结果未知；run 已中止 → 不执行。
   * 某个调用需要等人处理（审批 / 用户输入）→ 返回 `suspended`，之后的调用留到续跑时处理；
   * 续跑时重新进入本函数，按 PG 里的审批 / 输入请求结果继续。
   */
  async runStep(given: ToolStepContext): Promise<ToolStepOutcome> {
    await RunExecution.assertClaim();
    let ctx = given;
    const { eventLog } = this.deps;
    const msg = await eventLog.findByIdem(
      ctx.conversationId,
      assistantIdemKey(ctx.runId, ctx.step),
    );
    if (msg?.type !== "assistant_message") return { kind: "done" };
    const calls = msg.payload.content.flatMap((b) =>
      b.type === "tool_call" ? [{ id: b.id, name: b.name, input: b.input }] : [],
    );
    // scheduled tasks spec §7: read live for each step (a person's message absorbed since makes the
    // rest of the run attended)
    if (calls.length > 0 && ctx.unattended === undefined) {
      ctx = {
        ...ctx,
        unattended: await unattendedRunOf(this.deps.db, this.config, ctx.orgId, ctx.runId),
      };
    }
    let resolved: Resolved | undefined;
    const resolve = async (): Promise<Resolved> => {
      // 每步实时解析（连接器 / 插件状态可能在模型调用之后变化）
      if (!resolved) {
        // the request builder's rule: a skills catalog snapshot (even an empty one) or a person's
        // skill invocation in the log → Skill is offered (see skillLoadOffered)
        const skillLoad = await skillLoadOfferedIn(
          this.deps.db,
          this.deps.eventLog,
          ctx.conversationId,
        );
        resolved = await this.deps.registry.forAgent(ctx.orgId, {
          disabledTools: ctx.agent.disabledTools,
          subagentTools: ctx.agent.subagentTools,
          skillLoad,
          subagents: ctx.agent.subagents,
          child: ctx.parent !== undefined,
          forkChild: ctx.parent?.forSkill === true,
          sandboxConversationId: ctx.parent?.rootConversationId ?? ctx.conversationId,
          replay: ctx.conversationKind === "eval",
          source: ctx.source,
        });
      }
      return resolved;
    };
    // an `Agent` call's dispatch writes its result (the sub-agent runs in the background, agent
    // map spec §4.1), so no call keeps the step waiting on a sub-agent
    for (const call of calls) {
      if (await eventLog.findByIdem(ctx.conversationId, idem.result(ctx.runId, call.id))) continue;
      const waitingFor = await this.processCall(ctx, call, resolve);
      if (waitingFor) return { kind: "suspended", waitingFor };
    }
    return { kind: "done" };
  }

  /**
   * Writes, in the caller's transaction (`mandatory`), what a run that is being stopped (a person,
   * its deadline, a failure, an orphan repair) still owes its log: the report of its fork invocation
   * (phase D, `pairStoppedForks`; a still active fork child is stopped by the caller after its
   * commit). An `Agent` call has its result from its dispatch (agent map spec §4.1), so there is
   * nothing to write for it. Returns the fork's call id (the caller must not write a "not executed"
   * result for it), the highest seq written, and `fire`, a no-op kept for the callers' hook phase.
   */
  @Transactional({ propagation: "mandatory" })
  async stopOpenAgentCalls(
    runId: string,
  ): Promise<{ steps: number[]; callIds: Set<string>; toSeq: number | null; fire: () => void }> {
    const forks = await pairStoppedForks(this.deps.db, this.deps.eventLog, runId);
    return { steps: [], callIds: new Set(forks.callIds), toSeq: forks.toSeq, fire: () => {} };
  }

  /** The caller holds the terminal run and conversation locks. The terminal append notifies
   * readers for this result too, and shares its idempotency key with ordinary resumption. */
  @Transactional({ propagation: "mandatory" })
  async recoverBashIn(
    ctx: Pick<ToolStepContext, "orgId" | "accountId" | "conversationId" | "runId" | "step">,
    call: Pick<ToolCall, "id" | "input">,
  ): Promise<void> {
    const idemKey = idem.result(ctx.runId, call.id);
    if (await this.deps.eventLog.findByIdem(ctx.conversationId, idemKey)) return;
    const result = (await this.recoverBash(ctx, call)) ?? {
      content: UNKNOWN_RESULT_TEXT,
      isError: true,
    };
    await this.deps.eventLog.appendIn(ctx.conversationId, [
      {
        type: "tool_result",
        runId: ctx.runId,
        idemKey,
        payload: { step: ctx.step, callId: call.id, toolKey: "Bash", ...result },
      },
    ]);
  }

  /** A new run claim can resume between provider settlement and the tool_result append.
   * Read the journal for this exact call only. Never re-enter the tool or request a grant. */
  private async recoverBash(
    ctx: Pick<ToolStepContext, "orgId" | "accountId" | "conversationId" | "runId">,
    call: Pick<ToolCall, "id" | "input">,
  ) {
    const recorded = await this.sandboxes?.recoverCommand?.({
      orgId: ctx.orgId,
      accountId: ctx.accountId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      callId: call.id,
    });
    if (!recorded) return;
    if (recorded.kind === "uncertain")
      return { isError: true, recovery: "uncertain" as const, content: UNCERTAIN_COMMAND_TEXT };
    if (recorded.kind === "refused")
      return {
        isError: true,
        content: recorded.consent
          ? outsideSandboxConsentText(recorded.consent)
          : SCOPE_DENIED_TOOL_TEXT,
      };
    if (recorded.kind === "failed") return { isError: true, content: recorded.message };
    if (recorded.kind === "background") {
      const { id, description, output_path } = recorded.task;
      return {
        isError: false,
        content: managedStartedText(id, description, output_path),
        contentTypes: ["text"],
        view: { kind: "command" as const, description, exitCode: null, timedOut: false },
      };
    }
    const cfg = this.config.get();
    const result = recoveredBashResult(
      call.input as BashInput,
      recorded,
      cfg.sandbox.limits.maxCommandSeconds,
    );
    const spilled = await spillIfLarge(
      recorded.archive?.content ?? result.text,
      {
        spillChars: recorded.archive ? 0 : Math.min(cfg.tools.outputSpillChars, BASH_SPILL_CHARS),
        previewChars: cfg.tools.outputPreviewChars,
      },
      async (content) =>
        recorded.archive ??
        this.deps.outputs.save({
          orgId: ctx.orgId,
          conversationId: ctx.conversationId,
          callId: call.id,
          content,
          bashRunId: ctx.runId,
        }),
    );
    return {
      ...spilled,
      content: spilled.content + result.deferredHint,
      isError: result.isError,
      contentTypes: ["text"],
      view: result.view,
      display: result.display,
    };
  }

  /**
   * 处理一个尚无结果的调用。先看输入请求的轮次：最近一轮仍 pending → 继续等；否则本次是第
   * `已有轮数 + 1` 次调用，已有轮次时带 `ctx.resume`（answered → 答案，expired / cancelled → null）。
   * 本次调用「有开始无结果」→ 结果未知（spec 4.3）。返回需要等待的对象，或 undefined（已写结果）。
   */
  private async processCall(
    ctx: ToolStepContext,
    call: ToolCall,
    resolve: () => Promise<Resolved>,
  ): Promise<WaitingFor | undefined> {
    const rounds = await this.deps.questions.forCall(ctx.runId, call.id);
    const last = rounds.at(-1);
    if (last?.status === "pending") return inputWait(last);
    // skipped by the starter's message: the kernel writes the result, the tool is not called again
    // (spec D6: an extension would only see `answer: null`, an MCP call would be re-sent)
    if (last?.status === "skipped") {
      await this.writeResult(
        ctx,
        call.id,
        last.toolKey,
        skippedResult(last.toolKey, last.watch === true),
      );
      return undefined;
    }
    // a cancelled round is cancelled only by its run's stop, which writes the stopped result
    // itself: it never resumes (browser long waits spec §5.1, R24)
    if (last?.status === "cancelled") {
      this.deps.log.error("a cancelled input round reached a resume; writing the stopped result", {
        runId: ctx.runId,
        callId: call.id,
        questionId: last.id,
      });
      await this.writeResult(ctx, call.id, last.toolKey, {
        content: INPUT_CANCELLED_TEXT,
        isError: true,
      });
      return undefined;
    }
    // the call's network ask (one per call) and its live loopback port grant
    const ask = await this.deps.approvals.networkForCall(ctx.runId, call.id);
    const grant = await this.loopbackGrantOf(ctx.runId, call.id);
    const readyRerun = await this.readyLoopbackRerunOf(ctx.conversationId, ctx.runId, call.id);
    const site = approvedSiteAsk(ask) ?? (await this.siteRerunOf(ctx, call.id));
    let attempt = rounds.length + 1;
    // each time the call ran again (after its network ask, browser use spec §7.1, or a loopback
    // grant or ask) took one attempt more: input rounds asked after a re-run come after it, so
    // every re-run point the count has passed adds one, in order
    const reruns = rerunPoints(ask, grant, readyRerun, site);
    if (rounds.length > 0) {
      for (const p of [...reruns].sort((a, b) => a - b)) if (attempt > p) attempt += 1;
    }
    // A worker may have asked for input during a retry that is no longer permitted.
    // Only resumable rounds remain here. The recorded attempt sets the lower bound,
    // independent of whether an answer, a watcher or expiry settled the question.
    if (last) attempt = Math.max(attempt, last.attempt + 1);
    const resume: ToolResume | undefined = last
      ? {
          state: last.state,
          answer: last.status === "answered" ? last.answer : null,
          outcome:
            last.status === "answered" ? "answered" : last.status === "woken" ? "woken" : "expired",
        }
      : undefined;
    let started = await this.deps.eventLog.findByIdem(
      ctx.conversationId,
      idem.started(ctx.runId, call.id, attempt),
    );
    // a call that ran again (after a loopback grant or an approved ask) is looked at in its latest
    // attempt: a re-run that asked a network ask of its own resumes from that ask
    const historicalRetry = historicalPublicRetryAfter(ask);
    while (
      started?.type === "tool_call_started" &&
      (reruns.has(attempt) || historicalRetry === attempt)
    ) {
      const next = await this.deps.eventLog.findByIdem(
        ctx.conversationId,
        idem.started(ctx.runId, call.id, attempt + 1),
      );
      if (next?.type !== "tool_call_started") break;
      attempt += 1;
      started = next;
    }
    if (started?.type === "tool_call_started") {
      // a command that ran and was refused a network host waits for the device owner (network
      // ask-to-allow spec §6.2, P-D2): pending → wait on; settled → its kept result and the
      // outcome's note (the command is never run again; its tool.called was audited when it ran).
      // Public service decisions settle their original attempt from its kept result.
      // A loopback port ask (browser loopback port grants) too; a port that Full access or the
      // review model granted to this attempt has no ask: its grant row names the attempt, so the
      // call runs again in the next one, also after a crash between the grant and the re-run
      const askedHere =
        ask !== null &&
        (!asksPerAttempt(ask) ||
          (ask.detail as { attempt?: number } | null | undefined)?.attempt === attempt);
      const grantedHere = !askedHere && grant !== null && grant.attempt === attempt;
      const readyRerunHere = !askedHere && !grantedHere && readyRerun === attempt;
      const siteRerunHere = site !== null && site.attempt === attempt;
      if (askedHere || grantedHere || readyRerunHere || siteRerunHere) {
        const notes =
          askedHere && ask !== null
            ? settledNetworkNotes(ask, approvalHours(ask))
            : grantedHere
              ? [loopbackGrantedNote((grant as LoopbackGrantRow).port)]
              : [];
        if (notes === null) return approvalWait(ask as ApprovalRecord);
        const rerunsHere =
          !askedHere ||
          (ask?.detail?.kind === "service"
            ? serviceRerunAfter(ask) !== null
            : loopbackAskRerunAfter(ask) !== null || siteRerunHere || grant?.attempt === attempt);
        if (askedHere && ask !== null && !rerunsHere) {
          const kept = ask.detail?.result;
          // the device code the command printed is carried in the kept result: write its
          // display-only event here too (a crash before the ask's first write, or an older kept
          // result; the event's ids and the per-conversation code check keep it to one)
          const keptCode = validLoginCode(kept?.loginCode);
          const pre: AppendEvent[] =
            keptCode !== undefined &&
            !(await this.deps.eventLog.deviceCodeShown(ctx.conversationId, keptCode.code))
              ? [deviceCodeEvent(ctx.runId, ctx.step, call.id, keptCode)]
              : [];
          await this.writeResult(
            ctx,
            call.id,
            call.name,
            {
              ...keptExtras(kept),
              content: withNetworkNotes(kept?.content ?? UNKNOWN_RESULT_TEXT, notes),
              isError: kept?.isError ?? true,
              ...(kept?.review !== undefined && { review: kept.review }),
            },
            pre,
          );
          return undefined;
        }
        const rerun = await this.deps.eventLog.findByIdem(
          ctx.conversationId,
          idem.started(ctx.runId, call.id, attempt + 1),
        );
        if (rerun?.type !== "tool_call_started") {
          // the asked hosts are settled: only an earlier round's launch review is carried; a
          // granted loopback port's note goes with the re-run's result
          const { review: carriedReview } = carriedOf(rounds);
          const loopback = !siteRerunHere && (!askedHere || ask?.detail?.kind === "loopback");
          return this.runCall(
            ctx,
            call,
            await resolve(),
            attempt + 1,
            resume,
            { ...(carriedReview !== undefined && { review: carriedReview }) },
            siteRerunHere ? { site } : loopback ? { notes, loopbackRerun: true } : {},
          );
        }
        // the re-run started and its result was lost: the result is unknown, as below
        started = rerun;
      }
      // 确实开始执行过：照样审计 tool.called（耗时未知）；放行依据只认批准了所执行定义的审批记录
      const key = started.payload.toolKey;
      const approval = await this.deps.approvals.forCall(ctx.runId, call.id);
      const approved =
        approval?.status === "approved" && approval.specHash === started.payload.specHash
          ? approval
          : null;
      // a command that ran under the person's `command` approval: its review record and
      // authorization survive the lost result too (the ask is the whole truth on a resume)
      const commandAsk = await this.deps.approvals.commandForCall(ctx.runId, call.id);
      const command = commandAsk?.status === "approved" ? commandAsk : null;
      const authorization =
        approved !== null
          ? approvalAuthorization(approved)
          : command !== null
            ? approvalAuthorization(command)
            : null;
      const recovered = key === "Bash" ? await this.recoverBash(ctx, call) : undefined;
      const source =
        approved || recovered ? null : (await resolve()).tools.find((t) => t.key === key)?.source;
      await this.writeResult(
        ctx,
        call.id,
        key,
        {
          ...(recovered ?? { content: UNKNOWN_RESULT_TEXT, isError: true }),
          ...(command !== null && { review: this.personAllowRecord(command) }),
        },
        [],
        {
          durationMs: null,
          connectorId: approved
            ? approved.connectorId
            : source?.kind === "connector"
              ? source.connectorId
              : null,
          ...(authorization !== null && { authorization }),
        },
      );
      return undefined;
    }
    if (ctx.signal.aborted) {
      await this.writeResult(ctx, call.id, call.name, {
        content: RUN_STOPPED_TEXT,
        isError: true,
      });
      return undefined;
    }
    return this.runCall(ctx, call, await resolve(), attempt, resume, carriedOf(rounds));
  }

  private async runCall(
    ctx: ToolStepContext,
    call: ToolCall,
    resolved: Resolved,
    attempt: number,
    resume: ToolResume | undefined,
    /** What earlier input rounds of the call collected for its result ({@link carriedOf}). */
    carried: QuestionCarried = {},
    /**
     * A re-run after a granted loopback port: the notes written after its result, and that it is
     * the re-run (a port still refused is not asked about again in it).
     */
    rerun: { notes?: readonly string[]; loopbackRerun?: boolean; site?: SiteRerun } = {},
  ): Promise<WaitingFor | undefined> {
    // the command review's record for this call's result (absent: not reviewed, or no device)
    let review: ReviewRecord | undefined;
    const fail = async (content: string, key = call.name, view?: ToolView): Promise<undefined> => {
      await this.writeResult(ctx, call.id, key, {
        content,
        isError: true,
        ...(view !== undefined && { view }),
        ...(review !== undefined && { review }),
      });
      return undefined;
    };

    const tool = resolved.tools.find((t) => t.key === call.name);
    if (!tool) {
      // a hidden `<prefix>__*` ref covers every tool of that source (a disabled or needs_config
      // connector), so a call of one of them gets the reason, not "unknown tool"
      const covers = (ref: string) =>
        ref === call.name || (ref.endsWith("__*") && call.name.startsWith(ref.slice(0, -1)));
      const why =
        resolved.unavailable.find((u) => u.ref === call.name) ??
        resolved.hidden?.find((u) => covers(u.ref));
      if (why) return fail(unavailableText(call.name, why.reason));
      const parsed = parseToolKey(call.name);
      if (
        this.replicas &&
        parsed?.kind === "extension" &&
        (await this.sentTools(ctx, true))?.has(call.name)
      ) {
        const isolation = await this.isolatedToolUnavailable(
          ctx,
          call.name,
          parsed.plugin,
          parsed.tool,
        );
        if (isolation !== undefined) return fail(isolation);
      }
      let keys = resolved.tools.map((t) => t.key);
      // ToolSearch 模式：目录可能很大，只列内置工具与发出本次调用的请求里带了定义的工具
      if (resolved.toolSearch === true) {
        const sent = await this.sentTools(ctx);
        if (sent !== null) keys = keys.filter((k) => isAlwaysLoaded(k) || sent.has(k));
      }
      keys.sort();
      // In ToolSearch mode a name the model has not loaded (a catalog tool, or one it misspelled) is
      // the protocol asking it to search, not a failure: the row reads neutral like `not_loaded`.
      return fail(
        unknownToolText(call.name, keys, keys.includes(TOOL_SEARCH)),
        call.name,
        resolved.toolSearch === true ? { kind: "not_loaded" } : undefined,
      );
    }
    const outKey = tool.key;
    // ToolSearch 模式下，模型只能调用请求里带了完整定义的工具：目录里有、但发出本次调用的请求没加载 →
    // 明确错误，不自动加载（spec 5.5 / 6.3）。同一步里先 ToolSearch 再调用刚加载的工具同样报错。
    // This is the protocol working, not a failure: the `not_loaded` view lets the row read neutral.
    if (resolved.toolSearch === true && !isAlwaysLoaded(tool.key)) {
      const sent = await this.sentTools(ctx);
      if (sent !== null && !sent.has(tool.key))
        return fail(notLoadedText(tool.key), outKey, { kind: "not_loaded" });
    }

    let input: unknown;
    try {
      input = await resolveOutputRefs(call.input, (id) =>
        this.deps.outputs.load({ orgId: ctx.orgId, conversationId: ctx.conversationId }, id),
      );
    } catch (e) {
      if (e instanceof ToolError) return fail(e.message, outKey);
      throw e;
    }
    // A connector tool's schema comes from the connector and an isolated extension tool's from its
    // child (both untrusted): risky keywords are stripped and size and depth are bounded.
    const invalid = validateInput(tool.key, tool.spec, input, {
      untrusted: tool.source.kind === "connector" || tool.untrustedSchema === true,
      log: this.deps.log,
    });
    if (invalid !== null) return fail(invalid, outKey);

    // the per-call policy key (Platform tool spec §6.2): key and summary come from the resolved
    // input, while the approval binding below compares the raw call.input
    const callPolicy =
      (await tool.callPolicy?.(input, {
        orgId: ctx.orgId,
        accountId: ctx.accountId,
        agentId: ctx.agentId,
        conversationId: ctx.conversationId,
        rootConversationId: ctx.parent?.rootConversationId ?? ctx.conversationId,
        runId: ctx.runId,
        callId: call.id,
        rawInput: call.input,
        signal: ctx.signal,
      })) ?? null;
    // a deny with a reason (e.g. an unavailable operation): the reason is the tool error
    if (callPolicy?.policy === "deny" && callPolicy.denyReason !== undefined) {
      return fail(callPolicy.denyReason, outKey);
    }
    const policyKey = callPolicy?.key ?? tool.key;
    // person fields (platform web parity spec §4.2; profiles govern every approval R4, R5): the
    // person types the values in a secure input request, so an unattended run (a trial run has its
    // creator there) cannot make the call at all
    const personFields = callPolicy?.personFields;
    // a call whose result is shown once to the run's person is refused there the same way
    const personOnly = callPolicy?.personOnly === true;
    if ((personFields !== undefined || personOnly) && unattendedRules(ctx.unattended)) {
      return fail(
        personFields !== undefined
          ? PERSON_FIELDS_UNATTENDED_TEXT
          : callPolicy?.personDecides === true
            ? PERSON_DECIDES_UNATTENDED_TEXT
            : PERSON_ONLY_UNATTENDED_TEXT,
        outKey,
      );
    }

    // The step caches specs, but a previous tool in this step may have outlived a revocation.
    const silentDefault = tool.silentDefault;
    const policyTool = silentDefault
      ? {
          ...tool,
          defaultPolicy: (await silentDefault.confirm()) ? ("allow" as const) : ("ask" as const),
        }
      : tool;
    let decision = await this.decide(policyTool, ctx.agent, {
      orgId: ctx.orgId,
      accountId: ctx.accountId,
      agentId: ctx.agentId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      ...(ctx.parent !== undefined && {
        parentConversationId: ctx.parent.conversationId,
        rootConversationId: ctx.parent.rootConversationId,
        ...(ctx.parent.otherAgent !== undefined && { parentAgentDiffers: ctx.parent.otherAgent }),
      }),
      callPolicy,
      ...(ctx.unattended != null && { unattended: ctx.unattended }),
    });
    if (decision === "deny") return fail(deniedText(tool.key, callPolicy?.key), outKey);
    if (typeof decision === "object" && "refused" in decision) {
      if (decision.missingGrant !== undefined && ctx.unattended != null) {
        await this.recordMissingGrant(ctx.unattended.taskRunId, decision.missingGrant);
      }
      return fail(decision.refused, outKey);
    }
    if (typeof decision === "object" && "unavailable" in decision) {
      return fail(unavailableText(tool.key, decision.unavailable), outKey);
    }
    if (personOnly || personFields !== undefined) {
      // R6: a call only the person may confirm is always their own ask, never a grant or an
      // `allow` (the default policy already asks for them; this holds for any decision). Person
      // fields no longer force the consent (R5): it follows the call's policy, grants and profile
      if (personOnly && (decision === "allow" || "grant" in decision)) {
        decision = {
          ask: {
            toolKey: policyKey,
            specHash: tool.specHash,
            connectorId: tool.source.kind === "connector" ? tool.source.connectorId : null,
            requestedFor: ctx.accountId,
            approverRole: null,
            policy: "fixed",
          },
        };
      }
      // R5: only the person the run works for types the values or reads the result; a role
      // escalation cannot ask them
      if (typeof decision === "object" && "ask" in decision && decision.ask.requestedFor === null) {
        return fail(
          personFields !== undefined ? PERSON_FIELDS_ROLE_TEXT : PERSON_ONLY_ROLE_TEXT,
          outKey,
        );
      }
    }
    // 该调用已有审批（续跑）→ 按审批结果；没有且策略为 ask → 建审批并等待
    // （不写 tool_call_started：此时尚未开始执行）。
    let approval = await this.deps.approvals.forCall(ctx.runId, call.id);
    // 批准的是旧定义（等待期间工具定义变了）：原批准不适用于当前定义，策略仍需审批时按新定义重新审批。
    // An approval binds the exact input it showed (Platform tool spec §6.3): an approved record
    // whose stored input differs from the call's is not used.
    const liveAsk = typeof decision === "object" && "ask" in decision ? decision.ask : undefined;
    const orgAskChanged =
      approval !== null &&
      (!sameOrgAsk(approval.orgAskRevisions, liveAsk?.orgAskRevisions) ||
        (liveAsk?.orgAskRevisions !== undefined &&
          (approval.toolKey !== policyKey ||
            approval.specHash !== tool.specHash ||
            approval.requestedFor !== liveAsk.requestedFor ||
            approval.approverRole !== liveAsk.approverRole ||
            canonicalJson(approval.input) !== canonicalJson(call.input ?? {}))));
    const supersedesOrgAsk = orgAskChanged ? approval?.id : undefined;
    if (orgAskChanged || approval?.status === "superseded") approval = null;
    const approvedHere =
      approval?.status === "approved" &&
      approval.specHash === tool.specHash &&
      (liveAsk?.orgAskRevisions === undefined ||
        (approval.scope === "once" && approval.decidedBy !== null)) &&
      canonicalJson(approval.input) === canonicalJson(call.input ?? {});
    const stale = approval?.status === "approved" && !approvedHere;
    // the profile step (profiles govern every approval, R1-R3): an ask addressed to the person
    // with no approval governing the call yet is decided by the conversation's profile
    let auto: Extract<ProfileStepOutcome, { kind: "allow" }>["decision"] | undefined;
    let reviewUnsure = false;
    if ((!approval || stale) && typeof decision === "object" && "ask" in decision) {
      const step = await this.profileStep(ctx, call, tool, input, decision.ask, callPolicy);
      if (step.kind === "deny") return fail(toolReviewDeniedText(step.reason), outKey);
      if (step.kind === "allow") auto = step.decision;
      else reviewUnsure = step.unsure;
    }
    if (
      (!approval || stale) &&
      auto === undefined &&
      typeof decision === "object" &&
      "ask" in decision
    ) {
      approval = await this.deps.approvals.request({
        // after every earlier request of the call, whatever its kind (attempts share one key)
        attempt: (await this.lastAttempt(ctx.runId, call.id)) + 1,
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        step: ctx.step,
        callId: call.id,
        toolKey: policyKey,
        specHash: decision.ask.specHash,
        connectorId: decision.ask.connectorId,
        input: call.input,
        requestedFor: decision.ask.requestedFor,
        approverRole: decision.ask.approverRole,
        policy: decision.ask.policy,
        ...(callPolicy?.summary !== undefined && { summary: callPolicy.summary }),
        ...(supersedesOrgAsk !== undefined && { supersedesOrgAsk }),
        ...((decision.ask.orgAskRevisions !== undefined ||
          (callPolicy !== null && !callPolicy.remember)) && { scopes: ["once"] }),
        ...((callPolicy?.file !== undefined ||
          reviewUnsure ||
          decision.ask.orgAskRevisions !== undefined) && {
          detail: {
            ...(callPolicy?.file !== undefined && { file: callPolicy.file }),
            ...(reviewUnsure && { reviewUnsure: true as const }),
            ...(decision.ask.orgAskRevisions !== undefined && {
              orgAskRevisions: decision.ask.orgAskRevisions,
            }),
          },
        }),
      });
    }
    if (approval && approval.status !== "approved") {
      const refused = this.refusalText(approval);
      return refused === null ? approvalWait(approval) : fail(refused, outKey);
    }
    // 走到这里即放行：在（与当前定义一致的）审批下执行，否则是授权或策略放行
    let authorization: Authorization =
      approval?.status === "approved" && approvedHere
        ? approvalAuthorization(approval)
        : auto !== undefined
          ? { decisionSource: auto.source, profileRevision: auto.revision, decisionSeq: auto.seq }
          : typeof decision === "object" && "grant" in decision
            ? { grant: decision.grant }
            : { policy: "allow" };

    // the secure input (profiles govern every approval, R4): once the call's consent is settled
    // (approved here, a grant, an allow or the profile's decision), the person enters the call's
    // secret fields under every profile, before the command review
    let secureInputId: string | undefined;
    if (personFields !== undefined) {
      const secured = await this.secureInput(ctx, call, tool, policyKey, personFields);
      if (secured.kind === "wait") return secured.wait;
      if (secured.kind === "refused") return fail(secured.text, outKey);
      secureInputId = secured.id;
    }

    // Auto mode spec §5.1: the command review, after argument validation and the tool policy (and
    // its approval), before the plugin hooks and `tool_call_started`. A deny ends the call here; an
    // ask parks the run on the command approval (attended) or is a deny at once (unattended). An
    // already decided command approval resumes the call without re-reviewing.
    // Skill can return instructions from storage alone. Only its loader knows if the
    // resolved version needs a project read or file preparation. Neither can ask for
    // command approval, so defer the device check until just before sandbox entry.
    const deferSkill = tool.source.kind === "builtin" && tool.key === BUILTIN.Skill;
    const reviewed: ReviewOutcome = deferSkill
      ? { kind: "continue" }
      : await this.reviewCall(ctx, call, tool, input);
    if (reviewed.kind === "wait") return reviewed.wait;
    if (reviewed.kind === "result") {
      review = reviewed.review;
      return fail(reviewed.content, outKey);
    }
    review = reviewed.review;
    const reviewedRoots = {
      ...(deferSkill && {
        reviewSkillDevice: async (signal: AbortSignal) => {
          const checked = await this.reviewCall({ ...ctx, signal }, call, tool, input);
          if (checked.kind === "wait")
            throw new ToolError("Skill cannot request command approval.");
          review = checked.review;
          if (checked.kind === "result") throw new ToolError(checked.content);
          return {
            ...(checked.workingRoot !== undefined && { reviewedWorkingRoot: checked.workingRoot }),
            ...(checked.reviewedAgainst !== undefined && {
              reviewedAgainstRoot: checked.reviewedAgainst,
            }),
          };
        },
      }),
      workingRoot: reviewed.workingRoot,
      against: reviewed.reviewedAgainst,
      ...(reviewed.sandboxEscalation !== undefined && { escalation: reviewed.sandboxEscalation }),
      ...(reviewed.projectWriteRefusal && { projectWriteRefusal: reviewed.projectWriteRefusal }),
      ...(reviewed.outsideExec && { outsideExec: reviewed.outsideExec }),
      ...(reviewed.commandAsk?.command?.outsideExec && {
        outsideExec: reviewed.commandAsk.command.outsideExec,
      }),
      ...(reviewed.sandboxEscalationRefusal !== undefined && {
        escalationRefusal: reviewed.sandboxEscalationRefusal,
      }),
    };
    if (reviewed.commandAsk !== undefined)
      authorization = approvalAuthorization(reviewed.commandAsk);

    // tool.preExecute after policy and approval, before tool_call_started (F10)
    const hooks = this.deps.pluginHooks;
    const scope = hookScope(hooks, ctx);
    if (scope && hooks?.has("tool.preExecute")) {
      // sticky: a denial already logged for this call (e.g. a crash right after it)
      // is final: fail with the recorded reason, never re-run the hooks or execute the tool. Only
      // looked up when a tool.preExecute hook could run (M-2: no query without hooks); a denial is
      // written with the call's tool_result, so a call with a logged denial never runs again anyway.
      const prior = await this.deps.eventLog.findByIdem(
        ctx.conversationId,
        idem.hookDenied(ctx.runId, call.id),
      );
      if (prior?.type === "hook_denied") {
        return fail(hookDeniedText(prior.payload.plugin, prior.payload.reason), outKey);
      }
    }
    // payload only built when a tool hook is registered (zero overhead otherwise)
    const hookBase =
      scope && hooks && (hooks.has("tool.preExecute") || hooks.has("tool.postExecute"))
        ? {
            ...scope,
            step: ctx.step,
            callId: call.id,
            toolKey: tool.key,
            specHash: tool.specHash,
            input,
          }
        : null;
    if (hooks && hookBase && hooks.has("tool.preExecute")) {
      let verdict: Awaited<ReturnType<HookRunner["run"]>>;
      try {
        verdict = await hooks.run("tool.preExecute", hookBase, ctx.signal);
      } catch (e) {
        // run() rejects only when the run's signal aborted: an abort, never a deny
        if (ctx.signal.aborted) return fail(RUN_STOPPED_TEXT, outKey);
        throw e;
      }
      if (!verdict.allowed) {
        // hook_denied, its audit entry and the tool_result in one transaction (no window where the
        // denial is logged but the call has no result)
        const site = {
          orgId: ctx.orgId,
          conversationId: ctx.conversationId,
          runId: ctx.runId,
          accountId: ctx.accountId,
          agentId: ctx.agentId,
          idemKey: idem.hookDenied(ctx.runId, call.id),
        };
        const event = hookDeniedEvent(site, "tool.preExecute", verdict, {
          step: ctx.step,
          callId: call.id,
        });
        await this.writeResult(
          ctx,
          call.id,
          outKey,
          {
            content: hookDeniedText(verdict.plugin, verdict.reason),
            isError: true,
            ...(review !== undefined && { review }),
          },
          [event],
          undefined,
          [hookDeniedAudit(site, event.payload, verdict)],
        );
        return undefined;
      }
    }

    const admit = <T>(commit: () => Promise<T>): Promise<T> =>
      this.withOrgToolAdmission(
        ctx,
        tool,
        policyKey,
        call.input,
        approvedHere ? approval : null,
        auto,
        commit,
      );
    const admissionError = (error: unknown): OrgToolDenied | OrgToolPolicyChanged => {
      if (error instanceof OrgToolDenied || error instanceof OrgToolPolicyChanged) return error;
      throw error;
    };
    const changedPolicy = (error: unknown): Promise<WaitingFor | undefined> => {
      if (error instanceof OrgToolDenied)
        return fail(deniedText(tool.key, callPolicy?.key), outKey);
      if (error instanceof OrgToolPolicyChanged)
        return this.runCall(ctx, call, resolved, attempt, resume, carried, rerun);
      throw error;
    };

    // `Agent` (sub-agents spec §7.1, agent map spec §4.1): no tool_call_started; one transaction
    // makes the dispatch durable (its marker is the subagent_dispatches row) and writes the call's
    // immediate result, while the sub-agent runs in the background
    const dispatcher = this.deps.subagents;
    if (tool.source.kind === "builtin" && tool.key === AGENT_TOOL && dispatcher) {
      const parsed = AgentToolInput.safeParse(input);
      if (!parsed.success) {
        return fail(
          "Invalid agent call: pass description and prompt, and optionally subagent_type and model.",
          outKey,
        );
      }
      await RunExecution.assertClaim();
      const r = await dispatcher
        .dispatch({
          ctx,
          callId: call.id,
          input: parsed.data,
          call: { toolKey: outKey, authorization, startedAt: Date.now() },
          admit,
        })
        .catch(admissionError);
      if (r instanceof Error) return changedPolicy(r);
      if (r.kind === "refused") return fail(r.content, outKey);
      if (hooks && hookBase) {
        fireObserve(
          hooks,
          "tool.postExecute",
          {
            ...hookBase,
            isError: false,
            content: r.content,
            durationMs: 0,
          },
          ctx.signal,
          this.deps.log,
        );
      }
      return undefined;
    }

    // `SendMessage` and `SubagentHandback` (agent map spec §4.2, §4.3): no tool_call_started; each
    // write is idempotent by the call (the message in the sub-agent's log, the delivery in the
    // parent's), so a call retried after a crash sends nothing twice. A send that starts an idle
    // sub-agent writes its result with the dispatch, like `Agent`
    const messenger = this.deps.messages;
    if (
      tool.source.kind === "builtin" &&
      (tool.key === SEND_MESSAGE || tool.key === SUBAGENT_HANDBACK) &&
      messenger
    ) {
      const t0 = Date.now();
      let r: MessageOutcome | OrgToolDenied | OrgToolPolicyChanged;
      if (tool.key === SEND_MESSAGE) {
        const parsed = SendMessageInput.safeParse(input);
        if (!parsed.success) {
          return fail("Invalid SendMessage call: pass to and message.", outKey);
        }
        r = await messenger
          .toChild(ctx, call.id, parsed.data.to, parsed.data.message, {
            authorization,
            admit,
          })
          .catch(admissionError);
      } else {
        const parsed = HandbackInput.safeParse(input);
        if (!parsed.success) return fail("Invalid SubagentHandback call: pass message.", outKey);
        r = await messenger
          .toParent(ctx, "report", parsed.data.message, call.id, admit)
          .catch(admissionError);
      }
      if (r instanceof Error) return changedPolicy(r);
      if (r.isError) return fail(r.content, outKey);
      const durationMs = Date.now() - t0;
      if (r.logged !== true) {
        await this.writeResult(ctx, call.id, outKey, { content: r.content, isError: false }, [], {
          durationMs,
          connectorId: null,
          authorization,
        });
      }
      if (hooks && hookBase) {
        fireObserve(
          hooks,
          "tool.postExecute",
          { ...hookBase, isError: false, content: r.content, durationMs },
          ctx.signal,
          this.deps.log,
        );
      }
      return undefined;
    }

    if (
      rerun.site !== undefined &&
      (rerun.site.toolSpecHash !== tool.specHash ||
        rerun.site.callInputHash !== permissionScopeHash(call.input) ||
        !(await this.siteRetryAllowed(ctx, call.id, tool, input, rerun.site)))
    ) {
      return fail("This site approval is no longer valid. The action did not run.", outKey);
    }

    try {
      const outsideSubject =
        reviewed.commandAsk?.command?.outsideSubject ?? reviewed.outsideSubject;
      await admit(() =>
        this.deps.eventLog.append(ctx.conversationId, [
          {
            type: "tool_call_started",
            runId: ctx.runId,
            idemKey: idem.started(ctx.runId, call.id, attempt),
            payload: {
              step: ctx.step,
              callId: call.id,
              toolKey: tool.key,
              specHash: tool.specHash,
              ...(this.operationScoped(tool, input)
                ? {
                    permissionInput: {
                      callInputHash: permissionScopeHash(call.input),
                      resolvedInputHash: resolvedPermissionInputHash(input, outsideSubject),
                      ...(outsideSubject && { outsideSubject }),
                      ...(isEscalatedCall(tool.key, input)
                        ? { sandbox: "escalated" as const }
                        : {}),
                    },
                  }
                : {}),
            },
          },
        ]),
      );
    } catch (error) {
      return changedPolicy(error);
    }
    const t0 = Date.now();
    await RunExecution.assertClaim();
    let outcome = await this.execute(
      tool,
      input,
      ctx,
      call.id,
      resume,
      resolved.tools,
      reviewedRoots,
      // the approval the call runs under (a Platform write reads the person's values by it)
      approval?.status === "approved" && approvedHere
        ? {
            approvalId: approval.id,
            ...(approval.sessionConfirmed &&
              approval.decidedBy === ctx.accountId &&
              approval.requestedFor === ctx.accountId &&
              approval.runId === ctx.runId &&
              approval.callId === call.id &&
              approval.scope === "once" &&
              auto === undefined && { personallyConfirmed: true as const }),
          }
        : undefined,
      // or the automatic decision and the file bytes it was bound to (R7)
      auto === undefined
        ? undefined
        : {
            source: auto.source,
            ...(auto.fileSha256 !== undefined && { fileSha256: auto.fileSha256 }),
          },
      // and the submitted secure input holding the person's values
      secureInputId,
      rerun.site?.approval,
      policyTool.defaultPolicy === "allow" && decision === "allow" && !approvedHere
        ? silentDefault?.generation
        : undefined,
      attempt,
    );
    const durationMs = Date.now() - t0;
    await this.deps.hooks?.afterExecute?.(ctx.runId, call.id);
    // what earlier input rounds collected: a launch reviewed in a round that asked, the hosts a
    // service reported refused there (this round, a resume, finds the service running)
    outcome = withCarried(outcome, carried);
    // a device service launch's review during the call (ctx.deviceAccess, the call scope)
    if (review === undefined && outcome.kind !== "connection_required") review = outcome.review;
    // the record says a call ran outside the sandbox only when admission gave it that scope
    if (review !== undefined && isEscalatedCall(tool.key, input)) {
      const { sandbox: _asked, ...rest } = review;
      review = (await this.admittedOutsideSandbox(ctx.runId, call.id))
        ? { ...rest, sandbox: "escalated" }
        : rest;
    }

    // scheduled tasks spec §7, `fail` mode: no one answers an input request or connects an app
    if (unattendedFails(ctx.unattended) && ctx.unattended != null) {
      // a watched wait needs nobody: it stays allowed (browser long waits spec §5.2, R8)
      if (outcome.kind === "input_required" && outcome.watch === undefined) {
        outcome = {
          kind: "error",
          message: UNATTENDED_QUESTION_ERROR,
          ...(outcome.blocked !== undefined && { blocked: outcome.blocked }),
          ...(outcome.review !== undefined && { review: outcome.review }),
        };
      } else if (outcome.kind === "connection_required") {
        await this.recordMissingGrant(
          ctx.unattended.taskRunId,
          connectionGrantKey(outcome.connectorSlug),
        );
        outcome = { kind: "error", message: UNATTENDED_CONNECTION_ERROR(outcome.connectorName) };
      }
    }
    if (outcome.kind === "input_required") {
      const open =
        tool.source.kind === "plugin" && outcome.open !== undefined
          ? this.openOf(outcome.open, tool.source.plugin, tool.key)
          : undefined;
      const { open: _raw, ...asking } = outcome;
      const asked = await this.askInput(ctx, call.id, tool.key, attempt, {
        ...asking,
        ...(open !== undefined && { open }),
        source: tool.source,
      });
      if (typeof asked !== "string") return asked;
      outcome = {
        kind: "error",
        message: asked,
        ...(outcome.blocked !== undefined && { blocked: outcome.blocked }),
        ...(outcome.review !== undefined && { review: outcome.review }),
      };
    }

    // the images of the result (any tool): stored as `read` copies of the calling conversation,
    // named in the text and in `tool_result.media`, so a model with vision sees them after the
    // step's results and the person sees them on the call's row (tool result images design §2)
    const images =
      outcome.kind === "result"
        ? await storeResultImages(
            outcome.result,
            tool.key,
            this.storeResultImage(ctx),
            (err) =>
              this.deps.log.warn("cannot store an image of a tool result", {
                toolKey: tool.key,
                error: err instanceof Error ? err.message : String(err),
              }),
            ctx.signal,
          )
        : undefined;
    const rendered =
      outcome.kind === "result"
        ? renderResult(outcome.result, images?.texts)
        : { text: outcome.message, contentTypes: [], isError: true };
    // the tools a builtin (ToolSearch) reports as loaded: only keys available in this step and not
    // builtin, written to tool_result (the log is the source of truth)
    const loadedTools =
      outcome.kind === "result" && tool.source.kind === "builtin"
        ? loadedFrom(outcome.result, resolved.tools)
        : [];
    // the images the builtin Read stored for the call (vision-read design §1.2): builtins only,
    // so a plugin can never name an attachment for request building
    const builtinMedia =
      outcome.kind === "result" && tool.source.kind === "builtin"
        ? mediaFrom(outcome.result)
        : undefined;
    const allMedia = [...(builtinMedia ?? []), ...(images?.media ?? [])];
    const media = allMedia.length > 0 ? allMedia : undefined;
    // 显示摘要：只认插件 / 内置工具与内核的 resources 工具给的（连接器结果来自外部服务，不采信），
    // 校验不过就丢弃并告警
    const display =
      outcome.kind === "result" && (tool.source.kind !== "connector" || tool.source.resources)
        ? this.displayOf(outcome.result, tool.key)
        : undefined;
    // structured view: builtins only (extension and connector results never carry one)
    const view =
      outcome.kind === "result" && tool.source.kind === "builtin"
        ? this.viewOf(outcome.result, tool.key)
        : undefined;
    // inline card: plugin tools only, naming an inline view of the same extension
    const card =
      outcome.kind === "result" && tool.source.kind === "plugin"
        ? this.cardOf(outcome.result, tool.source.plugin, tool.key)
        : undefined;
    // a `gh auth login --web` device code (`Bash`; auto mode spec §6): display only, written under
    // this call before its result, never part of the result or the request the model sees
    const loginCode =
      outcome.kind === "result" && tool.source.kind === "builtin"
        ? loginCodeOf(outcome.result)
        : undefined;
    const cfg = this.config.get().tools;
    const spilled = await spillIfLarge(
      rendered.text,
      {
        // 内置工具可给更低的转存阈值（沙箱 bash 30000 字符）
        spillChars: Math.min(cfg.outputSpillChars, tool.spillChars ?? Number.POSITIVE_INFINITY),
        previewChars: cfg.outputPreviewChars,
      },
      (content) =>
        this.deps.outputs.save({
          orgId: ctx.orgId,
          conversationId: ctx.conversationId,
          callId: call.id,
          ...(tool.key === "Bash" && tool.source.kind === "builtin" && { bashRunId: ctx.runId }),
          content,
        }),
    );
    const pre: AppendEvent[] =
      outcome.kind === "connection_required"
        ? [
            {
              type: "connection_required",
              runId: ctx.runId,
              idemKey: idem.connection(ctx.runId, call.id),
              payload: {
                step: ctx.step,
                callId: call.id,
                // 事件 payload 字段名改名后不变（C27：日志确定性）
                appId: outcome.connectorId,
                appName: outcome.connectorName,
                ...(outcome.reconnect && { reconnect: true as const }),
              },
            },
          ]
        : [];
    if (
      loginCode !== undefined &&
      !(await this.deps.eventLog.deviceCodeShown(ctx.conversationId, loginCode.code))
    ) {
      // the per-call id makes a retry or a resumed run append it once; a second call (a task read
      // again, another command printing the same code) does not show the same code twice (P-D13)
      pre.push(deviceCodeEvent(ctx.runId, ctx.step, call.id, loginCode));
    }
    // a foreground command refused network hosts (network ask-to-allow spec §6.2): display-only
    // `network_blocked` before the result, then an ask to the device owner (the run waits; the
    // result is written when the ask settles) or notes after the output
    const reported =
      outcome.kind === "result" && tool.source.kind === "builtin"
        ? networkReportOf(outcome.result)
        : undefined;
    const callAudit: CallAudit = {
      durationMs,
      connectorId: tool.source.kind === "connector" ? tool.source.connectorId : null,
      authorization,
      // a device with an owner: every private host the command reached, audited once per
      // (operation, host) with the call's `tool.called`, in the transaction of its result
      // (device model simplification design §6.9)
      ...(reported !== undefined &&
        reported.privateAccess.length > 0 && {
          audits: privateAccessAudits(ctx, call.id, reported.deviceId, reported.privateAccess),
        }),
    };
    const commandReport =
      reported !== undefined && reported.blocked.length > 0
        ? { deviceId: reported.deviceId, blocked: reported.blocked }
        : undefined;
    // the denial line `Bash` left out of its content: appended here in the form that goes with
    // the network notes (`denialHintFor`), after the output (and its truncation line)
    const denialHint =
      outcome.kind === "result" && tool.source.kind === "builtin"
        ? denialHintOf(outcome.result)
        : undefined;
    // a device service's refusals reported in the call scope (browser use spec §7.1), any source:
    // asked as "always" only, the call runs again once approved
    // a report about another device than the conversation's is ignored: only the device the call
    // works in may be asked about, and only its owner
    const scoped =
      commandReport === undefined && (outcome.kind === "result" || outcome.kind === "error")
        ? await this.ownDeviceReport(ctx, outKey, outcome.blocked)
        : undefined;
    // the formatted result and its display-only fields, kept by an ask until it settles
    const keptResult = {
      text: rendered.text,
      content: spilled.content,
      isError: rendered.isError,
      ...(spilled.outputId !== undefined && { outputId: spilled.outputId }),
      ...(rendered.contentTypes.length > 0 && { contentTypes: rendered.contentTypes }),
      ...(display !== undefined && { display }),
      ...(view !== undefined && { view }),
      ...(media !== undefined && { media }),
      ...(review !== undefined && { review }),
      // carried into the kept result so a resumed run writes the event too (it was written
      // with `network_blocked` below when the ask was created)
      ...(loginCode !== undefined && { loginCode }),
      ...(denialHint !== undefined && { denialHint }),
    };
    const site =
      outcome.kind === "result" || outcome.kind === "error" ? outcome.siteAccess : undefined;
    if (site !== undefined) {
      const handled = await this.handleSiteAccess(
        ctx,
        call,
        tool,
        input,
        site,
        attempt,
        keptResult,
        pre,
        callAudit,
        rerun.site,
      );
      if (handled.kind === "wait") return handled.wait;
      if (handled.kind === "rerun") {
        return this.runCall(ctx, call, resolved, attempt + 1, resume, carried, {
          site: handled.site,
        });
      }
      await this.writeResult(
        ctx,
        call.id,
        outKey,
        {
          ...keptResult,
          content: withNetworkNotes(keptResult.content, [handled.note]),
          isError: true,
        },
        pre,
        callAudit,
      );
      return undefined;
    }
    // a device service's loopback refusal (browser loopback port grants), decided before the other
    // hosts: the conversation's permission profile grants the port (the call runs again now),
    // the run waits for the device owner, or a note says why the port stays closed; its host is
    // then not one of the address hosts below
    let serviceHosts = scoped?.hosts;
    let loopbackNotes: readonly string[] = [];
    if (scoped?.loopback !== undefined) {
      const lb = scoped.loopback;
      const otherHosts = scoped.hosts.filter(
        (h) => serviceHostKey(h.host) !== serviceHostKey(lb.host),
      );
      const handled = await this.loopbackBlocked(
        ctx,
        call,
        tool,
        input,
        outKey,
        { deviceId: scoped.deviceId, loopback: lb, url: scoped.url, otherHosts },
        attempt,
        keptResult,
        rerun.loopbackRerun === true,
        pre,
        callAudit,
      );
      if (handled.kind !== "none") {
        serviceHosts = otherHosts;
        if (handled.kind === "wait") {
          if (hooks && hookBase) {
            fireObserve(
              hooks,
              "tool.postExecute",
              { ...hookBase, isError: rendered.isError, content: handled.content, durationMs },
              ctx.signal,
              this.deps.log,
            );
          }
          return handled.wait;
        }
        if (handled.kind === "rerun") {
          return this.runCall(
            ctx,
            call,
            resolved,
            attempt + 1,
            resume,
            { ...(carried.review !== undefined && { review: carried.review }) },
            { notes: handled.notes, loopbackRerun: true },
          );
        }
        loopbackNotes = handled.notes;
      }
    }
    const destination = scoped?.privateDestination;
    const proposal =
      destination &&
      tool.source.kind === "plugin" &&
      tool.source.plugin === "browser" &&
      browserDestination({
        host: destination.host,
        port: destination.port,
        layer: "address",
        class: "private",
      });
    const report =
      commandReport ??
      (scoped === undefined || serviceHosts === undefined || serviceHosts.length === 0
        ? undefined
        : {
            deviceId: scoped.deviceId,
            // Browser reports are untrusted. Only a validated exact destination can prompt.
            blocked: serviceHosts.map(({ host, layer }) =>
              proposal && layer === "address" && host === proposal.host
                ? { host: proposal.destination, port: proposal.port, layer: "private" as const }
                : { host, layer, port: 443 },
            ),
          });
    let content = spilled.content;
    if (report !== undefined) {
      const handled = await this.networkBlocked(
        ctx,
        call.id,
        outKey,
        input,
        report,
        pre,
        callAudit,
        loopbackNotes.length === 0
          ? keptResult
          : { ...keptResult, content: withNetworkNotes(keptResult.content, loopbackNotes) },
        reviewedRoots.escalation,
        reviewedRoots.escalationRefusal,
        scoped === undefined
          ? undefined
          : {
              name: tool.source.kind === "plugin" ? tool.source.plugin : tool.key,
              attempt,
              url: scoped.url,
            },
      );
      if (handled.kind === "wait") {
        if (hooks && hookBase) {
          fireObserve(
            hooks,
            "tool.postExecute",
            { ...hookBase, isError: rendered.isError, content: handled.content, durationMs },
            ctx.signal,
            this.deps.log,
          );
        }
        return handled.wait;
      }
      if (handled.event !== null) pre.push(handled.event);
      content = withNetworkNotes(
        withNetworkNotes(content, loopbackNotes) + denialHintFor(denialHint, handled.addressNote),
        handled.notes,
      );
    } else
      content = withNetworkNotes(content, loopbackNotes) + denialHintFor(denialHint, undefined);
    // a re-run after a granted loopback port: its note after the result
    content = withNetworkNotes(content, rerun.notes ?? []);
    await this.writeResult(
      ctx,
      call.id,
      outKey,
      {
        content,
        isError: rendered.isError,
        ...(spilled.outputId !== undefined && { outputId: spilled.outputId }),
        ...(rendered.contentTypes.length > 0 && { contentTypes: rendered.contentTypes }),
        ...(loadedTools.length > 0 && { loadedTools }),
        ...(media !== undefined && { media }),
        ...(display !== undefined && { display }),
        ...(view !== undefined && { view }),
        ...(card !== undefined && { card }),
        ...(review !== undefined && { review }),
      },
      pre,
      callAudit,
    );
    // a sub-agent that needs a personal connection: mirrored in the root conversation of its tree
    // for display (sub-agents spec §9, agent map spec §7; not a wait, the child got the connect
    // text as its result)
    if (outcome.kind === "connection_required" && ctx.parent !== undefined) {
      await this.surfaceConnectInRoot(ctx, ctx.parent, call.id, tool.key).catch((err: unknown) =>
        this.deps.log.warn("cannot surface a sub-agent's connect card in its root conversation", {
          runId: ctx.runId,
          err,
        }),
      );
    }
    if (hooks && hookBase) {
      fireObserve(
        hooks,
        "tool.postExecute",
        { ...hookBase, isError: rendered.isError, content, durationMs },
        ctx.signal,
        this.deps.log,
      );
    }
    return undefined;
  }

  /** Take the organization authority before the transaction's durable start. */
  private withOrgToolAdmission<T>(
    ctx: ToolStepContext,
    tool: ResolvedTool,
    policyKey: string,
    input: unknown,
    approval: ApprovalRecord | null,
    automatic: Extract<ProfileStepOutcome, { kind: "allow" }>["decision"] | undefined,
    commit: () => Promise<T>,
  ): Promise<T> {
    const locks = this.permissionLocks;
    const recheck = async () => {
      const db = this.deps.db;
      // Stabilize the recorded approver's membership before taking the authority lock.
      const member =
        approval?.status === "approved" &&
        approval.orgAskRevisions !== undefined &&
        approval.decidedBy !== null
          ? await db
              .selectFrom("memberships")
              .select("role")
              .where("org_id", "=", ctx.orgId)
              .where("account_id", "=", approval.decidedBy)
              .$if(locks !== undefined, (query) => query.forShare())
              .executeTakeFirst()
          : undefined;
      await locks?.acquire({ orgId: ctx.orgId }, { kind: "admit" });
      const unattended = unattendedRules(ctx.unattended);
      const current = await readOrgToolPolicy(db, ctx.orgId, tool.key, policyKey, unattended);
      if (current.policy === "deny") throw new OrgToolDenied();
      if (automatic !== undefined && !(await this.canAdmitRecordedProfile(ctx, automatic)))
        throw new OrgToolPolicyChanged();
      if (current.policy !== "ask") return;
      if (
        approval?.status !== "approved" ||
        approval.toolKey !== policyKey ||
        approval.specHash !== tool.specHash ||
        approval.scope !== "once" ||
        approval.decidedBy === null ||
        !sameOrgAsk(approval.orgAskRevisions, current.revisions) ||
        canonicalJson(approval.input) !== canonicalJson(input ?? {})
      )
        throw new OrgToolPolicyChanged();
      if (!member) throw new OrgToolDenied();
      if (approval.requestedFor === null) {
        if (
          approval.approverRole === null ||
          approval.decidedBy === ctx.accountId ||
          !roleAtLeast(member.role, approval.approverRole)
        )
          throw new OrgToolDenied();
      } else {
        if (approval.decidedBy !== approval.requestedFor) throw new OrgToolDenied();
        if (tool.requiredRole !== undefined && !roleAtLeast(member.role, tool.requiredRole))
          throw new OrgToolPolicyChanged();
      }
    };
    return locks === undefined
      ? recheck().then(commit)
      : withTransactionFencePrelude(recheck, commit);
  }

  private async canAdmitRecordedProfile(
    ctx: ToolStepContext,
    decision: Extract<ProfileStepOutcome, { kind: "allow" }>["decision"],
  ): Promise<boolean> {
    const profiles = this.approvalProfile;
    if (profiles?.canAdmitRecorded === undefined) return true;
    try {
      return await profiles.canAdmitRecorded({
        orgId: ctx.orgId,
        rootConversationId: ctx.parent?.rootConversationId ?? ctx.conversationId,
        profile: decision.source === "full-access" ? "full-access" : "approve-for-me",
        revision: decision.revision,
      });
    } catch (error) {
      this.deps.log.warn("cannot check a recorded profile decision; asking the person", {
        conversationId: ctx.conversationId,
        error,
      });
      return false;
    }
  }

  /**
   * The profile step (profiles govern every approval, R1-R3) of an ask `decide` returned for a call
   * no approval governs yet. It applies only to an ask addressed to the person (no role, the root
   * conversation's own owner), in an attended interactive chat, and for a tool that does not
   * itself require the person's interaction (D3); a call's secret fields are asked afterwards in a
   * secure input request whatever it decides (R4). Request approval asks; Auto allows; Approve for
   * me asks the review model, whose unsure answer asks the person. An `allow` or `deny` is recorded
   * once (`tool_ask_decided` and its audit row). A resumed call reuses an eligible allow or the
   * recorded deny. If the ceiling invalidates an allow, the person decides instead.
   */
  private async profileStep(
    ctx: ToolStepContext,
    call: ToolCall,
    tool: ResolvedTool,
    input: unknown,
    ask: AskRequest,
    callPolicy: CallPolicy | null,
  ): Promise<ProfileStepOutcome> {
    const asks: ProfileStepOutcome = { kind: "ask", unsure: false };
    const profiles = this.approvalProfile;
    const reviewer = this.toolReview;
    if (profiles === undefined || reviewer === undefined) return asks;
    if (ask.orgAskRevisions !== undefined) return asks;
    if (ask.approverRole !== null || ask.requestedFor === null) return asks;
    if (ctx.unattended != null) return asks;
    // a change of what the person consents to: they answer it themself, never their profile
    if (callPolicy?.personDecides === true) return asks;
    if (tool.spec.annotations?.requiresUserInteraction === true) return asks;
    // Reuse the decision if its profile is still eligible. A ceiling change leaves started work alone.
    const bindingHash = askBindingHash(ask.toolKey, ask.specHash, call.input);
    const idemKey = `tool_ask_decided:${ctx.runId}:${call.id}:${bindingHash}`;
    const recorded = await this.deps.eventLog.findByIdem(ctx.conversationId, idemKey);
    if (recorded?.type === "tool_ask_decided") {
      const outcome = askDecisionOf(recorded);
      if (outcome.kind === "allow" && !(await this.canAdmitRecordedProfile(ctx, outcome.decision)))
        return asks;
      return outcome;
    }
    const rootConversationId = ctx.parent?.rootConversationId ?? ctx.conversationId;
    let resolved: Awaited<ReturnType<ConversationApprovalProfile["resolve"]>>;
    try {
      resolved = await profiles.resolve({
        orgId: ctx.orgId,
        rootConversationId,
        requestedFor: ask.requestedFor,
      });
    } catch (err) {
      this.deps.log.warn("cannot read the conversation's permission profile; asking the person", {
        conversationId: ctx.conversationId,
        callId: call.id,
        err,
      });
      return asks;
    }
    if (resolved === null || resolved.profile === "request-approval") return asks;
    let decision: { outcome: "allow" | "deny"; reason: string; source: AskDecisionSource };
    if (resolved.profile === "full-access") {
      decision = { outcome: "allow", reason: TOOL_AUTO_REASON, source: "full-access" };
    } else {
      const parent = ctx.parent;
      const verdict = await reviewer.review({
        orgId: ctx.orgId,
        rootConversationId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        step: ctx.step,
        callId: call.id,
        accountId: ctx.accountId,
        signal: ctx.signal,
        toolKey: ask.toolKey,
        title: tool.spec.title ?? null,
        summary: callPolicy?.summary ?? null,
        input,
        inputSchema: tool.spec.inputSchema,
        // a sub-agent's review counts on its parent run, as the command review's does
        ...(parent !== undefined && {
          parentRunId: parent.runId,
          ...(parent.budgetRunId !== undefined && { budgetRunId: parent.budgetRunId }),
        }),
        hookFacts: {
          accountId: ctx.accountId,
          agentId: ctx.agentId,
          agentVersion: ctx.agentVersion,
          conversationKind: ctx.conversationKind,
          parent:
            parent === undefined
              ? undefined
              : {
                  conversationId: parent.conversationId,
                  runId: parent.runId,
                  callId: parent.callId,
                },
        },
      });
      if (verdict.decision === "ask") return { kind: "ask", unsure: true };
      decision = { outcome: verdict.decision, reason: verdict.reason, source: "review-model" };
    }
    const fileSha256 = callPolicy?.file?.sha256;
    const event = await this.recordAskDecision(ctx, idemKey, {
      step: ctx.step,
      callId: call.id,
      toolKey: ask.toolKey,
      specHash: ask.specHash,
      bindingHash,
      outcome: decision.outcome,
      decisionSource: decision.source,
      reason: decision.reason,
      profileRevision: resolved.revision,
      ...(fileSha256 !== undefined && { fileSha256 }),
    });
    return askDecisionOf(event);
  }

  /** Records an automatic decision once (R2) and announces it after the commit. */
  private async recordAskDecision(
    ctx: ToolStepContext,
    idemKey: string,
    payload: EventPayload<"tool_ask_decided">,
  ): Promise<AskDecidedEvent> {
    const { event, fresh } = await this.recordAskDecisionIn(ctx, idemKey, payload);
    if (fresh) await this.deps.eventLog.notify(ctx.conversationId, event.seq);
    return event;
  }

  /**
   * The `tool_ask_decided` event and, when this call wrote it, its audit row
   * `tool.ask_auto_decided`, in one transaction: a retry or another replica returns the recorded
   * event and audits nothing (every automatic decision is audited exactly once).
   */
  @Transactional()
  private async recordAskDecisionIn(
    ctx: ToolStepContext,
    idemKey: string,
    payload: EventPayload<"tool_ask_decided">,
  ): Promise<{ event: AskDecidedEvent; fresh: boolean }> {
    const report = await this.deps.eventLog.appendInReport(ctx.conversationId, [
      { type: "tool_ask_decided", runId: ctx.runId, idemKey, payload },
    ]);
    const event = report.events[0];
    if (event?.type !== "tool_ask_decided") throw new Error("The ask decision was not recorded");
    const fresh = report.fresh[0] === true;
    if (fresh) {
      await audit(this.deps.db, {
        actorAccountId: ctx.accountId,
        orgId: ctx.orgId,
        action: "tool.ask_auto_decided",
        target: ctx.conversationId,
        detail: {
          callId: payload.callId,
          runId: ctx.runId,
          toolKey: payload.toolKey,
          outcome: payload.outcome,
          decisionSource: payload.decisionSource,
          profileRevision: payload.profileRevision,
          reason: payload.reason,
        },
      });
    }
    return { event, fresh };
  }

  /**
   * The command review of one call (auto mode spec §5.1, §5.4), after argument validation and the
   * tool policy (and its approval), before the plugin hooks and execution. The device facts come
   * from the same `ConversationDevices.forTool` the tool enters; with no device (or a deployment
   * without a review service) the call runs unreviewed and fails on its own if it cannot. A deny is
   * final whatever the mode and approvals; an `ask` waits for the device owner's `command` approval
   * when the run is attended, and is a deny at once when it is not. A command approval already
   * asked is the whole truth on a resume: the call is never reviewed twice.
   */
  private async reviewCall(
    ctx: ToolStepContext,
    call: ToolCall,
    tool: ResolvedTool,
    input: unknown,
  ): Promise<ReviewOutcome> {
    // a device tool of a run another account triggered never uses the owner's device: refused
    // here, with no review and no review model call (the tools refuse it the same way)
    if (this.operationScoped(tool, input) && ctx.ownerAccountId !== ctx.accountId)
      return {
        kind: "result",
        content: DEVICE_OF_ANOTHER_ACCOUNT_TEXT,
        review: denyRecord("rule", null, "The run's account is not the conversation's owner"),
      };
    if (this.operationScoped(tool, input)) {
      let scoped: ReviewOutcome | null;
      try {
        scoped = await this.reviewPermissionCall(ctx, call, tool, input);
      } catch (error) {
        // fail closed: a permission evidence conflict or an owner check that refuses while the
        // call is asked about, reviewed or matched to its grant is a refusal of this call, never a
        // run error and never a run of it
        if (!(error instanceof ApiError) || !FAIL_CLOSED_CODES.has(error.code)) throw error;
        this.deps.log.warn("permission review refused the call", {
          conversationId: ctx.conversationId,
          callId: call.id,
          err: error,
        });
        const content = permissionCheckFailedText(error.message);
        return { kind: "result", content, review: denyRecord("rule", null, error.message) };
      }
      if (scoped) return scoped;
    }
    const review = this.deps.review;
    const devices = this.deps.devices;
    if (review === undefined || devices === undefined) return { kind: "continue" };
    if (!isReviewedCall(tool.key, input)) return { kind: "continue" };
    const asked = await this.deps.approvals.commandForCall(ctx.runId, call.id);
    const rootConversationId = ctx.parent?.rootConversationId ?? ctx.conversationId;
    if (asked !== null && asked.status !== "superseded") {
      const settled = this.settledCommandAsk(asked, tool.key);
      // an approved call runs in the root it was reviewed against only while the device still runs
      // in the mode recorded with the ask; otherwise the tool decides its working root afresh. A
      // judged root that is the recorded workspace (free mode) is not carried either
      // ({@link carriedRoot}): the tool maps it to the held instance's workspace as always
      if (settled.kind === "continue" && settled.workingRoot !== undefined) {
        const now = await devices.reviewFacts(ctx.orgId, rootConversationId, ctx.conversationId);
        if (
          now === null ||
          now.mode !== asked.command?.mode ||
          carriedRoot({ workspace: now.workspace, workingRoot: settled.workingRoot }) === undefined
        ) {
          // the root the person approved stays the one judged (B-18): only the carried root goes
          return { ...settled, workingRoot: undefined };
        }
      }
      return settled;
    }
    const facts = await devices.reviewFacts(ctx.orgId, rootConversationId, ctx.conversationId);
    if (facts === null) return { kind: "continue" }; // no device: the tool fails on its own
    const kind = reviewKindOf(tool.key);
    const attended = ctx.unattended == null && ctx.accountId === facts.ownerAccountId;
    // a command over the ceiling is refused before any review: no stage reads it in full, and no
    // approval could bind a text the person cannot see (hardening spec R8)
    if (kind === "command") {
      const text = textField(input, "command");
      if (text.length > COMMAND_ASK_MAX_CHARS) {
        return {
          kind: "result",
          content: commandTooLongText(text.length),
          review: denyRecord("rule", null, commandTooLongReason(text.length)),
        };
      }
    }
    const verdict = await review.review({
      orgId: ctx.orgId,
      conversationId: rootConversationId,
      runId: ctx.runId,
      accountId: ctx.accountId,
      toolKey: tool.key,
      input,
      mode: facts.mode,
      // the working root: a bound project's root, where commands start and writes need no ask
      workspace: facts.workingRoot,
      // the owner's home, never the project root: the home-level rules stay where they were
      home: facts.home,
      // and the device workspace's home, so a project outside every home still protects it
      deviceHome: facts.deviceHome,
      attended,
      step: ctx.step,
      callId: call.id,
      signal: ctx.signal,
      ...reviewParentOf(ctx.parent),
      agentId: ctx.agentId,
      agentVersion: ctx.agentVersion,
      ...(ctx.conversationKind !== undefined && { conversationKind: ctx.conversationKind }),
    });
    if (verdict.decision === "allow") {
      return {
        kind: "continue",
        review: allowRecord(verdict),
        workingRoot: carriedRoot(facts),
        reviewedAgainst: facts.workingRoot,
      };
    }
    if (verdict.decision === "deny") {
      return {
        kind: "result",
        content: commandDeniedText(verdict.reason, kind),
        review: denyRecord(verdict.by, verdict.rule, verdict.reason),
      };
    }
    // ask
    const command = kind === "command" ? textField(input, "command") : tool.key;
    if (!attended) {
      const reason = verdict.reason;
      // an automation's run records the held class on its task run (shown there, never a grant)
      if (ctx.unattended != null) {
        await this.recordReviewHold(ctx.unattended.taskRunId, kind);
      }
      return {
        kind: "result",
        content: commandUnattendedText(reason, kind),
        review: denyRecord(verdict.by, verdict.rule, reason),
      };
    }
    const detail: CommandAskDetail = {
      deviceId: facts.deviceId,
      deviceName: facts.deviceName,
      mode: facts.mode,
      kind,
      // the whole command the approval covers (the event keeps a clamped copy for display)
      command,
      // a relative path as it will be written: resolved against the working root
      // (every path a GenerateImage call writes, comma-separated)
      ...(kind === "write" && {
        path: clipText(
          writePathsOf(tool.key, input)
            .map((p) =>
              facts.workingRoot === undefined ? p : pathAgainstWorkingRoot(p, facts.workingRoot),
            )
            .join(", "),
          4096,
        ),
      }),
      rule: verdict.rule,
      reason: clipText(verdict.reason, COMMAND_ASK_TEXT_MAX_CHARS),
      // the root the review judged, always (the workspace in free mode): the approved call runs
      // against what the person approved, not a later snapshot
      ...(facts.workingRoot !== undefined && { workingRoot: facts.workingRoot }),
    };
    let ask: ApprovalRecord;
    try {
      ask = await this.deps.approvals.requestCommand({
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        step: ctx.step,
        callId: call.id,
        requestedFor: facts.ownerAccountId,
        detail,
        // `once` always; `session` only for a concrete rule class, never an `unsure.*` catch-all (P-D2)
        scopes: isSessionGrantableRule(verdict.rule) ? ["once", "session"] : ["once"],
      });
    } catch (err) {
      // fail closed: an ask that cannot be created is a deny, never a run of the held call
      this.deps.log.warn("command ask could not be created; denying the call", {
        conversationId: ctx.conversationId,
        callId: call.id,
        err,
      });
      const reason = "The approval could not be created";
      return {
        kind: "result",
        content: commandDeniedText(reason, kind),
        review: denyRecord(verdict.by, verdict.rule, reason),
      };
    }
    return { kind: "wait", wait: approvalWait(ask) };
  }

  /**
   * Whether this call takes the managed route's permission review: a managed builtin once
   * activated ({@link MANAGED_OPERATION_TOOLS}) whose call enters the device ({@link entersDevice}).
   */
  private operationScoped(tool: ResolvedTool, input: unknown): boolean {
    return (
      tool.source.kind === "builtin" &&
      this.deps.permissionOperations?.has(tool.key) === true &&
      entersDevice(tool.key, input)
    );
  }
  @Transactional()
  private async recordReviewHold(taskRunId: string, kind: ReviewKind): Promise<void> {
    await appendMissingGrant(this.deps.db, taskRunId, reviewHoldKey(kind));
  }

  /**
   * The permission review of a managed call, with the escalation state a continued restricted
   * `Bash` call carries to its tool (its sandbox hints: retry with `sandbox: "escalated"` only
   * where this device and org allow it).
   */
  private async reviewPermissionCall(
    ctx: ToolStepContext,
    call: ToolCall,
    tool: ResolvedTool,
    input: unknown,
  ): Promise<ReviewOutcome | null> {
    const note: {
      escalation?: "available" | "escalated";
      refusal?: string;
      projectWriteRefusal?: BuiltinCallContext["projectWriteRefusal"];
    } = {};
    const outcome = await this.reviewPermissionCallWith(ctx, call, tool, input, note);
    if (outcome?.kind !== "continue") return outcome;
    return {
      ...outcome,
      ...(note.escalation !== undefined && { sandboxEscalation: note.escalation }),
      ...(note.refusal !== undefined && { sandboxEscalationRefusal: note.refusal }),
      ...(note.projectWriteRefusal && { projectWriteRefusal: note.projectWriteRefusal }),
    };
  }
  private async reviewPermissionCallWith(
    ctx: ToolStepContext,
    call: ToolCall,
    tool: ResolvedTool,
    input: unknown,
    note: {
      escalation?: "available" | "escalated";
      refusal?: string;
      projectWriteRefusal?: BuiltinCallContext["projectWriteRefusal"];
    },
  ): Promise<ReviewOutcome | null> {
    if (
      !this.permissionAuthority ||
      !this.permissionGrants ||
      !this.permissionLocks ||
      !this.deps.devices ||
      !this.deps.review
    )
      return null;
    const permissionLocks = this.permissionLocks;
    const previous = await this.deps.approvals.commandForCall(ctx.runId, call.id);
    // A settled refusal belongs to this call, not to a replaceable permission revision.
    if (previous && !["pending", "approved", "superseded"].includes(previous.status))
      return this.settledCommandAsk(previous, tool.key);
    const devices = this.deps.devices;
    const readDevice = () =>
      devices.reviewFacts(
        ctx.orgId,
        ctx.parent?.rootConversationId ?? ctx.conversationId,
        ctx.conversationId,
      );
    let device = await readDevice();
    if (!device) return null;
    // a run another account triggered never uses the owner's device (the tool refuses it): there
    // is no permission authority of that account here to review against
    if (ctx.accountId !== device.ownerAccountId) return null;
    const use = {
      orgId: ctx.orgId,
      deviceId: device.deviceId,
      holderConversationId: ctx.conversationId,
      actor: { accountId: ctx.accountId, conversationId: ctx.conversationId, runId: ctx.runId },
      authority: toolCallAuthority(ctx),
    };
    // The first owner call has no committed roots. Establish them under the lifecycle
    // lease before preview, then read the same binding again for command review.
    if (device.needsOwnerStart) {
      if (
        !this.sandboxes ||
        !(await this.permissionAuthority.isActiveMember(ctx.orgId, ctx.accountId))
      )
        throw new ApiError("forbidden", "The device owner is no longer authorized.");
      if (
        unattendedRules(ctx.unattended) &&
        !(await liveDelegation(this.deps.db, {
          orgId: ctx.orgId,
          deviceId: device.deviceId,
          accountId: ctx.accountId,
          taskId: ctx.unattended.taskId,
        }))
      )
        throw new ApiError("forbidden", "Confirm an active device grant for this task.");
      try {
        await this.sandboxes.ensureRunning(use, ctx.signal);
      } catch (err) {
        ctx.signal.throwIfAborted();
        this.deps.log.warn("cannot start the owner device before review", {
          deviceId: device.deviceId,
          err,
        });
        throw new ApiError(
          "device.unavailable",
          "The device could not start. Check its connection and try again.",
        );
      }
      device = await readDevice();
      if (
        !device ||
        device.deviceId !== use.deviceId ||
        device.ownerAccountId !== ctx.accountId ||
        device.needsOwnerStart
      )
        throw new ApiError("conflict", "The device workspace changed or could not be verified.");
    }
    const preview = () =>
      (this.permissionAuthority as SandboxOperationAuthority).previewCall(
        use,
        { runId: ctx.runId, callId: call.id },
        ctx.signal,
        "widening",
      );
    let facts = await preview();
    // the facts first: a device not yet started (or not yet probed) whose review depends on them
    // is started under the normal lifecycle lease, which records a cloud instance's permission
    // evidence or a local one's installed binding, and read again
    if (
      facts.availability.state === "unprobed" &&
      (!facts.unattended || facts.taskApproval) &&
      this.sandboxes &&
      REVIEWED_ON_FACTS.has(tool.key)
    ) {
      try {
        await this.sandboxes.ensureRunning(use, ctx.signal);
        facts = await preview();
      } catch (err) {
        // a start that fails leaves the facts unverified (the conservative branch below); the
        // tool's own entry reports the device's state
        ctx.signal.throwIfAborted();
        this.deps.log.warn("cannot start the device before its review; reviewing unverified", {
          conversationId: ctx.conversationId,
          deviceId: device.deviceId,
          err,
        });
      }
    }
    if (facts.unattended && !facts.taskApproval) {
      // an unattended run never runs a call outside the sandbox: no one could approve it
      if (isEscalatedCall(tool.key, input)) {
        const content = escalationRefusedText(ESCALATION_UNATTENDED_WHY, facts.workingRoot);
        return { kind: "result", content, review: denyRecord("rule", null, content) };
      }
      return null;
    }
    if (facts.availability.state !== "supported") {
      // still unverified: the conservative command review decides (every profile), but a call
      // that needs more reach is refused now: admission could never run what an approval allowed
      const unverified = buildPermissionCandidate(
        { toolKey: tool.key, specHash: tool.specHash, rawInput: call.input, validatedInput: input },
        // Whole-instance reach requires verified support. Do not ask for a directory grant
        // while the provider cannot confirm the instance boundary.
        facts.owner ? facts : { ...facts, baseWriteDirectories: [facts.workingRoot] },
        [device.home, device.deviceHome],
        {
          backgroundMaxSeconds: backgroundMaxSeconds(this.config.get()),
          workspace: device.workspace,
        },
      );
      if (unverified.kind === "in-scope") return null;
      // a device that cannot run scoped work at all says why (R9); one not checked yet says that
      const content =
        unverified.kind !== "proposal"
          ? unverified.message
          : facts.availability.state === "unsupported"
            ? admissionUnavailableText(facts.availability.cause ?? { kind: "runtime" })
            : PERMISSION_SUPPORT_UNVERIFIED_TEXT;
      return { kind: "result", content, review: denyRecord("rule", null, content) };
    }
    if (tool.key === "Bash" && textField(input, "command").length > COMMAND_ASK_MAX_CHARS)
      return {
        kind: "result",
        content: commandTooLongText(textField(input, "command").length),
        review: denyRecord("rule", null, "The command exceeds the review limit"),
      };
    const escalated = isEscalatedCall(tool.key, input);
    const project = facts.projectWriteAuthority;
    if (tool.key === "Bash" && !escalated && project)
      note.projectWriteRefusal = async (dropped) => {
        const denied = dropped.some(
          (path) =>
            posix.isAbsolute(path) &&
            posix.normalize(path) === path &&
            withinDirectory(path, project.path) &&
            !isSandboxWriteDenied(path) &&
            !facts.baseWriteDirectories.some((root) => withinDirectory(path, root)),
        );
        if (denied) return PROJECT_CONFIRMATION_REQUIRED;
        return undefined;
      };
    // the escalation state the tool's hints read: a Bash call (every profile runs it in the
    // sandbox) on a device and org whose ceiling allows running outside the sandbox
    if (tool.key === "Bash" && !facts.escalationRefusal)
      note.escalation = escalated ? "escalated" : "available";
    // where it cannot (a layer's outside-sandbox setting is off, the runtime cannot), the hints
    // say why and who changes it, in the escalation refusal's per-layer words
    else if (tool.key === "Bash" && facts.escalationRefusal && !escalated)
      note.refusal = facts.escalationRefusal;
    // candidate building runs for every profile: the profile only chooses who approves
    const buildCandidate = (gitRoots?: ReadonlyMap<string, string>) =>
      buildPermissionCandidate(
        {
          toolKey: tool.key,
          specHash: tool.specHash,
          rawInput: call.input,
          validatedInput: input,
        },
        tool.key === "Bash" && !escalated && project
          ? { ...facts, baseWriteDirectories: [...facts.baseWriteDirectories, project.path] }
          : facts,
        [device.home, device.deviceHome],
        {
          backgroundMaxSeconds: backgroundMaxSeconds(this.config.get()),
          ...(gitRoots !== undefined && { gitRoots }),
          workspace: device.workspace,
        },
      );
    let built = buildCandidate();
    // a device with an owner: a directory outside the write roots is proposed as its nearest git
    // root, looked up on the device (device model simplification design, §6.2)
    if (
      facts.owner === true &&
      built.kind === "proposal" &&
      built.candidate.scopeKind === "directories-and-hosts" &&
      built.candidate.permissionScope.writeDirectories.length > 0
    ) {
      const gitRoots = await this.gitRootsOf(
        ctx,
        device.deviceId,
        built.candidate.permissionScope.writeDirectories,
      );
      if (gitRoots.size > 0) built = buildCandidate(gitRoots);
    }
    if (built.kind === "unsupported") {
      // a Bash reach the restricted scope cannot grant: retrying outside the sandbox may (a
      // protected location's text names the escalation itself)
      const content =
        note.escalation === "available" && built.code === "unbounded-scope"
          ? `${built.message}${ESCALATION_RETRY_HINT}`
          : built.message;
      return { kind: "result", content, review: denyRecord("rule", null, content) };
    }
    let candidate = built.kind === "proposal" ? built.candidate : undefined;
    // In-scope scheduled work keeps the ordinary unattended review. Only a concrete
    // widening request can use task authority or wait for an owner decision.
    if (facts.taskApproval && !candidate && !previous) return null;
    const delegated =
      !!candidate &&
      coversExpansion(
        facts.delegation,
        candidate.scopeKind === "sandbox-escalation",
        candidate.permissionScope,
      );
    let outsideExec: OutsideSandboxExec | undefined;
    let outsideSubject: string | undefined;
    if (facts.owner && candidate?.scopeKind === "sandbox-escalation") {
      const fresh = planOutsideExec(
        input as BashInput,
        facts.workingRoot,
        this.config.get(),
        ctx.deadline,
      );
      const frozen = previous?.command?.outsideExec;
      outsideExec =
        frozen &&
        frozen.cwd === fresh.cwd &&
        frozen.command === fresh.command &&
        Boolean(frozen.background) === Boolean(fresh.background) &&
        frozen.timeoutMs <= fresh.timeoutMs
          ? frozen
          : fresh;
      outsideSubject = await outsideExecSubject(outsideExec);
      const { candidateHash: _oldHash, ...presentation } = candidate;
      const exact = {
        ...presentation,
        binding: {
          ...presentation.binding,
          resolvedInputHash: resolvedPermissionInputHash(input, outsideSubject),
        },
      };
      candidate = { ...exact, candidateHash: permissionCandidateHash(exact) };
    }
    // who approves this call's crossing: the person, the review model, or nobody (Full access
    // grants it within the device's ceilings); a sub-agent's escalation never goes to nobody
    const approver = approverForCrossing({
      profile: facts.profile,
      crossing: candidate ? crossingOfCandidate(candidate) : "sensitive",
      delegated,
      owner: facts.owner ?? false,
      subAgent: ctx.parent !== undefined,
    });
    if (
      facts.owner &&
      previous?.status === "approved" &&
      previous.command?.sessionConfirmed !== true
    )
      throw new ApiError("forbidden", "This device operation needs a current owner confirmation.");
    // a device with an owner: the person's approval of a directory wrote the conversation's
    // directory, which now covers the call, so no proposal is left; the approval settles it
    if (
      facts.owner === true &&
      previous?.status === "approved" &&
      !candidate &&
      previous.command?.permissionCandidate?.scopeKind === "directories-and-hosts"
    )
      return this.settledCommandAsk(previous, tool.key);
    // a sensitive-command consent the person settled (no proposed reach): the call runs under
    // the base scope it was asked under; the approval adds nothing
    if (
      previous &&
      previous.status !== "superseded" &&
      !candidate &&
      !previous.command?.permissionCandidate
    ) {
      const settled = this.settledCommandAsk(previous, tool.key);
      // the root the person approved is carried only while the device still runs in the mode
      // recorded with the ask (B-18: the judged root stays the one recorded)
      if (
        settled.kind === "continue" &&
        settled.workingRoot !== undefined &&
        (device.mode !== previous.command?.mode ||
          carriedRoot({ workspace: device.workspace, workingRoot: settled.workingRoot }) ===
            undefined)
      )
        return { ...settled, workingRoot: undefined };
      return settled;
    }
    if (
      previous &&
      previous.status !== "superseded" &&
      candidate &&
      previous.command?.permissionCandidate?.candidateHash === candidate.candidateHash
    ) {
      if (previous.status !== "approved") return this.settledCommandAsk(previous, tool.key);
      const grant = await withTransactionFencePrelude(
        () =>
          permissionLocks.acquire(
            {
              orgId: facts.orgId,
              deviceId: facts.deviceId,
              rootConversationId: facts.rootConversationId,
            },
            { kind: "admit" },
          ),
        () => this.findPermissionGrant(candidate),
      );
      if (grant) return this.settledCommandAsk(previous, tool.key);
    }
    if (candidate) {
      const existingGrant = await withTransactionFencePrelude(
        () =>
          permissionLocks.acquire(
            {
              orgId: facts.orgId,
              deviceId: facts.deviceId,
              rootConversationId: facts.rootConversationId,
            },
            { kind: "admit" },
          ),
        () => this.findPermissionGrant(candidate),
      );
      if (existingGrant) {
        if (
          existingGrant.scopeKind !== candidate.scopeKind ||
          permissionScopeHash(existingGrant.expansion) !==
            permissionScopeHash(candidate.permissionScope)
        )
          return {
            kind: "result",
            content:
              "This call already has different permission evidence; submit a new call with the intended directory scope.",
            review: denyRecord("rule", null, "Conflicting permission evidence"),
          };
        return {
          kind: "continue",
          workingRoot: carriedRoot(device),
          reviewedAgainst: facts.workingRoot,
          ...(outsideExec && outsideSubject && { outsideExec, outsideSubject }),
          // the evidence's real source: the person's approval, the review model's allow or the
          // Full access auto-grant
          review: {
            decision: "allow",
            by:
              existingGrant.source === "human"
                ? "person"
                : existingGrant.source === "review-model"
                  ? "classifier"
                  : "rule",
            rule: null,
            reason: "The exact current call already has approved permission evidence.",
            profile: facts.profile,
            profileRevision: facts.profileRevision,
            scopeRevision: facts.scopeRevision,
            decisionSource: existingGrant.source,
            crossing: crossingOfCandidate(candidate),
            ...(candidate.escalation ? { sandbox: "escalated" as const } : {}),
          },
        };
      }
    }
    const verdict = await this.deps.review.review({
      orgId: ctx.orgId,
      conversationId: facts.rootConversationId,
      runId: ctx.runId,
      accountId: ctx.accountId,
      toolKey: tool.key,
      input,
      mode: device.mode,
      workspace: facts.workingRoot,
      // a device with an owner writes its rules' roots: a command writing in one (the home in
      // free mode, an approved directory) is no outside write
      // Resolve cd against the task's exact approved roots so review also sees the command after it.
      ...(facts.owner === true && {
        writeRoots:
          facts.taskApproval && delegated && candidate
            ? [...facts.baseWriteDirectories, ...candidate.permissionScope.writeDirectories]
            : facts.baseWriteDirectories,
      }),
      home: device.home,
      deviceHome: device.deviceHome,
      attended: !facts.taskApproval,
      step: ctx.step,
      callId: call.id,
      signal: ctx.signal,
      ...reviewParentOf(ctx.parent),
      agentId: ctx.agentId,
      agentVersion: ctx.agentVersion,
      ...(ctx.conversationKind ? { conversationKind: ctx.conversationKind } : {}),
      permissionProfile: facts.profile,
      ...(facts.taskApproval && { taskApproval: true }),
      delegated,
      ownerDevice: facts.owner ?? false,
      ...(candidate ? { permissionCandidate: candidate } : {}),
      ...(note.escalation === "available" ? { escalationAvailable: true } : {}),
    });
    // who decided: the review knows the call's consents (a credential consent sends a Full access
    // escalation to the review model); without its answer, the profile's approver
    const decidedBy = verdict.approver ?? (facts.taskApproval && delegated ? "task" : approver);
    if (decidedBy === "task" && verdict.decision === "ask") {
      const kind = reviewKindOf(tool.key);
      if (ctx.unattended != null) await this.recordReviewHold(ctx.unattended.taskRunId, kind);
      return {
        kind: "result",
        content: commandUnattendedText(verdict.reason, kind),
        review: denyRecord(verdict.by, verdict.rule, verdict.reason),
      };
    }
    if (candidate && (decidedBy === "review-model" || decidedBy === "task")) {
      await withTransactionFencePrelude(
        () =>
          permissionLocks.acquire(
            {
              orgId: facts.orgId,
              deviceId: facts.deviceId,
              rootConversationId: facts.rootConversationId,
            },
            { kind: "admit" },
          ),
        () => this.recordPermissionReview(candidate, verdict, decidedBy === "task"),
      );
    }
    // Full access: the crossing is granted for this call, recorded exactly once (its event, the
    // audit row and the grant in one fenced transaction); a fixed deny never reaches this
    if (candidate && decidedBy === "none" && verdict.decision === "allow") {
      if (!this.autoGrants) throw new Error("Permission auto-grants are unavailable");
      await this.autoGrants.record(candidate, verdict.sensitive ?? []);
    }
    const provenance = {
      profile: facts.profile,
      profileRevision: facts.profileRevision,
      scopeRevision: facts.scopeRevision,
    };
    if (verdict.decision === "deny")
      return {
        kind: "result",
        content: commandDeniedText(verdict.reason, reviewKindOf(tool.key)),
        review: { ...denyRecord(verdict.by, verdict.rule, verdict.reason), ...provenance },
      };
    if (verdict.decision === "allow")
      return {
        kind: "continue",
        workingRoot: carriedRoot(device),
        reviewedAgainst: facts.workingRoot,
        ...(outsideExec && outsideSubject && { outsideExec, outsideSubject }),
        review: {
          ...allowRecord(verdict),
          ...provenance,
          decisionSource:
            decidedBy === "task"
              ? "task-grant"
              : verdict.by === "classifier"
                ? "review-model"
                : facts.profile === "full-access"
                  ? "full-access"
                  : "scope",
          ...(candidate
            ? { crossing: crossingOfCandidate(candidate) }
            : verdict.crossing
              ? { crossing: verdict.crossing }
              : {}),
          // Only a granted escalation runs outside the sandbox.
          ...(candidate?.escalation &&
          (verdict.by === "classifier" || decidedBy === "none" || decidedBy === "task")
            ? { sandbox: "escalated" as const }
            : {}),
        },
      };
    // an ask: the sensitive-command consent (no proposed reach: approved, the call runs under the
    // base scope) or the displayed expansion (approved, the call's grant is issued)
    const kind = reviewKindOf(tool.key);
    // every path the call writes (a GenerateImage call's suffixed paths, comma-separated)
    const filePaths = kind === "write" ? writePathsOf(tool.key, input).filter(Boolean) : [];
    if (
      project &&
      candidate?.scopeKind === "directories-and-hosts" &&
      filePaths.some((target) =>
        withinDirectory(pathAgainstWorkingRoot(target, facts.workingRoot), project.path),
      )
    ) {
      const content = PROJECT_CONFIRMATION_REQUIRED;
      return { kind: "result", content, review: denyRecord("rule", null, content) };
    }
    const ask = await this.deps.approvals.requestCommand({
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      step: ctx.step,
      callId: call.id,
      requestedFor: ctx.accountId,
      // `session` only for a consent rule class with no expansion (a grant is per call)
      scopes: !candidate && isSessionGrantableRule(verdict.rule) ? ["once", "session"] : ["once"],
      detail: {
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        mode: device.mode,
        kind,
        command: tool.key === "Bash" ? textField(input, "command") : tool.key,
        rule: verdict.rule,
        reason: clipText(verdict.reason, COMMAND_ASK_TEXT_MAX_CHARS),
        workingRoot: facts.workingRoot,
        ...(outsideExec && { outsideExec }),
        ...(outsideSubject && { outsideSubject }),
        ...(verdict.approvalReason && { approvalReason: verdict.approvalReason }),
        ...(candidate
          ? {
              permissionCandidate: candidate,
              permissionScope: candidate.permissionScope,
              candidateHash: candidate.candidateHash,
              // a directory: the conversation's on a device with an owner, else this call's
              ...(crossingOfCandidate(candidate) === "directory" && {
                directoryScope:
                  facts.owner === true ? ("conversation" as const) : ("call" as const),
              }),
              ...(candidate.targetPath
                ? { targetPath: candidate.targetPath, path: candidate.targetPath }
                : {}),
              ...(candidate.escalation ? { escalation: candidate.escalation } : {}),
            }
          : filePaths.length > 0
            ? {
                path: clipText(
                  filePaths.map((p) => pathAgainstWorkingRoot(p, facts.workingRoot)).join(", "),
                  4096,
                ),
              }
            : {}),
      },
    });
    return { kind: "wait", wait: approvalWait(ask) };
  }

  /**
   * Whether an execution of this call was admitted outside the sandbox (a per-call escalation's
   * full reach, under any profile): an intent past admission, or one revoked after dispatch, whose
   * device-wide scope came from the call's escalation grant.
   */
  // org-filter: runId is the call context's own run (ctx.runId), a runtime uuid, never caller input
  private async admittedOutsideSandbox(runId: string, callId: string): Promise<boolean> {
    const rows = await this.deps.db
      .selectFrom("sandbox_operation_intents as i")
      .select(["i.rules", "i.state", "i.outcome_unknown"])
      .where("i.run_id", "=", runId)
      .where("i.call_id", "=", callId)
      .where("i.method", "in", ["exec", "background"])
      .execute();
    return rows.some((r) => {
      const admitted = r.state === "revoked" ? r.outcome_unknown : r.state !== "pending";
      return admitted && r.rules.outsideSandbox === true;
    });
  }
  /**
   * The nearest git root of each of `dirs` on a device with an owner, read under the run's
   * current claim (`SandboxService.nearestGitRoots`). A directory without one, or a lookup that
   * cannot run (no claim, the device not running, a refused read), is left out: its proposal is
   * the directory itself.
   */
  private async gitRootsOf(
    ctx: ToolStepContext,
    deviceId: string,
    dirs: readonly string[],
  ): Promise<Map<string, string>> {
    const claim = currentExecutionClaim();
    if (!this.sandboxes || !claim || claim.conversationId !== ctx.conversationId) return new Map();
    try {
      return await this.sandboxes.nearestGitRoots(
        {
          orgId: ctx.orgId,
          deviceId,
          holderConversationId: ctx.conversationId,
          silent: true,
          actor: { accountId: ctx.accountId, conversationId: ctx.conversationId, runId: ctx.runId },
          authority: toolCallAuthority(ctx),
        },
        claim,
        dirs,
        ctx.signal,
      );
    } catch (err) {
      ctx.signal.throwIfAborted();
      this.deps.log.warn("git root not looked up; proposing the directory", {
        conversationId: ctx.conversationId,
        deviceId,
        err,
      });
      return new Map();
    }
  }
  @Transactional()
  private findPermissionGrant(candidate: PermissionCandidate) {
    if (!this.permissionGrants) throw new Error("Permission grants are unavailable");
    return this.permissionGrants.findForAdmission(candidate.binding);
  }
  @Transactional()
  private async recordPermissionReview(
    candidate: PermissionCandidate,
    verdict: { decision: "allow" | "ask" | "deny"; by: "rule" | "classifier"; reason: string },
    task = false,
  ): Promise<void> {
    if (!this.permissionGrants) throw new Error("Permission grants are unavailable");
    await this.permissionGrants.assertCurrent(candidate.binding);
    const events = await this.deps.eventLog.appendIn(candidate.binding.conversationId, [
      {
        type: "permission_reviewed",
        runId: candidate.binding.runId,
        payload: {
          ...candidate,
          outcome: verdict.decision,
          reason: verdict.reason,
          // A task grant supplies the crossing. Sensitive consents still require review.
          decisionSource: task
            ? "task-grant"
            : verdict.by === "classifier"
              ? "review-model"
              : "rule",
        },
      },
    ]);
    const event = events[0];
    if (!event) throw new Error("The review event was not recorded");
    if (verdict.decision === "allow" && (task || verdict.by === "classifier"))
      await this.permissionGrants.issueLocked(candidate, {
        source: task ? "task-grant" : "review-model",
        reviewEventSeq: event.seq,
        decidedBy: null,
      });
  }

  /** The outcome of a call whose `command` approval was already asked (a resume). */
  private settledCommandAsk(ask: ApprovalRecord, toolKey: string): ReviewOutcome {
    const kind = reviewKindOf(toolKey);
    const rule = ask.command?.rule ?? null;
    if (ask.status === "pending") return { kind: "wait", wait: approvalWait(ask) };
    if (ask.status === "approved") {
      return {
        kind: "continue",
        commandAsk: ask,
        review: this.personAllowRecord(ask),
        workingRoot: ask.command?.workingRoot,
        reviewedAgainst: ask.command?.workingRoot,
      };
    }
    if (ask.status === "denied") {
      const reason = ask.denyReason;
      return {
        kind: "result",
        content: commandDeclinedText(reason, kind),
        review: denyRecord("person", rule, reason ?? "The user declined."),
      };
    }
    const text =
      ask.status === "expired" ? approvalExpiredText(approvalHours(ask)) : APPROVAL_CANCELLED_TEXT;
    return { kind: "result", content: text, review: denyRecord("person", rule, text) };
  }

  /**
   * The review record of a command (or write) the person allowed: its scope, and for a shell
   * command the SHA-256 of the text the ask holds in full, so an audit can match record and text.
   */
  private personAllowRecord(ask: ApprovalRecord): ReviewRecord {
    const binding = ask.command?.permissionCandidate?.binding;
    const escalated = ask.command?.permissionCandidate?.scopeKind === "sandbox-escalation";
    return {
      ...(escalated ? { sandbox: "escalated" as const } : {}),
      ...(binding
        ? {
            profile: binding.profile,
            profileRevision: binding.profileRevision,
            scopeRevision: binding.scopeRevision,
            decisionSource: "human" as const,
          }
        : {}),
      decision: "allow",
      by: "person",
      rule: ask.command?.rule ?? null,
      reason: ask.command?.reason ?? "The user allowed this call.",
      ...((ask.scope === "once" || ask.scope === "session") && { scope: ask.scope }),
      ...(ask.command !== null &&
        ask.command.kind === "command" && {
          commandHash: sha256Hex(ask.command.command),
        }),
    };
  }

  /**
   * A foreground command's refused network hosts (network ask-to-allow spec §6.2, §6.8, §8.3):
   * the `network_blocked` event, the missing grants of an unattended run, and either notes for the
   * result written now, or (device-layer hosts worth asking) `network_blocked` and the call's
   * `tool.called` audit written now, the result kept in a network ask to the device's owner and
   * the run's wait. The kept result is the formatted one (≤ 16 KB: larger output is archived)
   * followed by the notes written now; it is written with the decision's note when the ask
   * settles (P-D2).
   */
  private async networkBlocked(
    ctx: ToolStepContext,
    callId: string,
    toolKey: string,
    input: unknown,
    report: { deviceId: string; blocked: ReportedHost[] },
    pre: readonly AppendEvent[],
    callAudit: CallAudit,
    result: NetworkAskDetail["result"] & {
      text: string;
      review?: ReviewRecord;
      /** The command's sandbox denial line (`denialHintFor`), kept with the plan's notes. */
      denialHint?: DenialHint;
    },
    /** Admission's verdict for this call: `available` when it may run outside the sandbox. */
    escalation?: "available" | "escalated",
    /** Why this call could not run outside the sandbox here (absent when it could). */
    escalationRefusal?: string,
    /**
     * A device service's refusals (browser use spec §7.1): the extension whose service asked and
     * the call's attempt. Only private Browser decisions can trigger a retry.
     */
    service?: { name: string; attempt: number; url: string | null },
    /**
     * Plan-only pass: compute the `network_blocked` event and every refused host's note without
     * opening a second network ask (used when a loopback ask already takes this call's ask slot).
     */
    planOnly?: true,
  ): Promise<
    | { kind: "wait"; wait: WaitingFor; content: string }
    | {
        kind: "write";
        event: AppendEvent | null;
        notes: string[];
        addressNote?: NetworkPlan["addressNote"];
      }
  > {
    const hosts = blockedEventHosts(report.blocked);
    if (hosts.length === 0) return { kind: "write", event: null, notes: [] };
    const event: AppendEvent = {
      type: "network_blocked",
      runId: ctx.runId,
      idemKey: networkBlockedIdemKey(ctx.runId, callId),
      payload: { step: ctx.step, callId, hosts },
    };
    const network = this.deps.network;
    if (network === undefined) return { kind: "write", event, notes: [] };
    const run = hosts.some((h) => h.layer === "device" || h.layer === "private")
      ? await network.grants.runState(ctx.runId, report.deviceId)
      : null;
    // Private and Browser approvals are independent of public coverage.
    const sandbox = await network.sandbox?.hostRefusal({
      orgId: ctx.orgId,
      deviceId: report.deviceId,
    });
    const privateCommand = hosts.some((h) => h.layer === "private");
    if (privateCommand && service && ctx.unattended)
      return { kind: "write", event, notes: [unattendedNetworkNote(hosts.map((h) => h.host))] };
    const failPrivate = privateCommand && unattendedFails(ctx.unattended);
    const taskDelegation =
      failPrivate && ctx.unattended
        ? await liveDelegation(this.deps.db, {
            orgId: ctx.orgId,
            accountId: ctx.accountId,
            deviceId: report.deviceId,
            taskId: ctx.unattended.taskId,
          })
        : undefined;
    const remembered = privateCommand
      ? await this.rememberedPrivateHosts(ctx.orgId, report.deviceId)
      : undefined;
    const plan = planNetworkAsk(hosts, run, {
      unattended: ctx.unattended,
      taskCoversPrivateHost: (host) =>
        coversExpansion(taskDelegation, false, { writeDirectories: [], hosts: [host] }),
      ...(remembered && { privateHostsFull: remembered.size >= OPERATION_RULES_MAX_PRIVATE_HOSTS }),
      ...(sandbox !== undefined &&
        (service !== undefined
          ? serviceAskTerms(sandbox)
          : {
              ...deviceAskTerms(sandbox),
              // the hint follows admission's verdict for this call (never a recomputation), and
              // only the open network makes a private address the one thing escalation adds
              escalation: addressEscalationHint(escalation, sandbox.box.networkMode),
            })),
      ...(service === undefined && escalationRefusal !== undefined && { escalationRefusal }),
    });
    // A sandbox can block a host despite its saved approval. Preserve the normal ask.
    for (const { host, layer } of hosts) {
      if (layer === "private" && remembered?.has(canonicalHost(host)))
        plan.notes.push(
          `[network] This computer blocked remembered private host ${host}. Ask the user to remove and re-approve it on the device page.`,
        );
    }
    if (ctx.unattended != null) {
      for (const key of plan.missingGrants) {
        await this.recordMissingGrant(ctx.unattended.taskRunId, key);
      }
    }
    const offer = plan.offer;
    const addressNote = plan.addressNote;
    if (plan.ask.length === 0 || offer !== PRIVATE_ASK_OFFER)
      return { kind: "write", event, notes: plan.notes, addressNote };
    // plan-only pass (loopback ask takes this call's ask slot): keep every other refused host's
    // note without opening a second ask
    if (planOnly === true) {
      return {
        kind: "write",
        event,
        notes: [...plan.notes, serviceAskedNote(plan.ask.map((h) => h.host))],
        addressNote,
      };
    }
    // one ask per call: a service call that ran again after its ask is not asked again; only a
    // would-be ask is replaced, the plan's other notes (a host on the list, not yet applied) stay
    if (
      service !== undefined &&
      (await this.deps.approvals.networkForCall(ctx.runId, callId)) !== null
    ) {
      return {
        kind: "write",
        event,
        notes: [...plan.notes, serviceAskedNote(plan.ask.map((h) => h.host))],
        addressNote,
      };
    }
    // the device's owner is the only person who may decide (spec §5.2)
    const owner = await this.deps.db
      .selectFrom("devices")
      .select("owner_account_id")
      .where("id", "=", report.deviceId)
      .where("org_id", "=", ctx.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (owner === undefined) return { kind: "write", event, notes: plan.notes, addressNote };

    let { content, outputId } = result;
    if (Buffer.byteLength(content, "utf8") > NETWORK_ASK_KEPT_MAX_BYTES && outputId === undefined) {
      // output under the spill threshold but over what an ask keeps: archive it after all
      const spilled = await spillIfLarge(
        result.text,
        { spillChars: 0, previewChars: this.config.get().tools.outputPreviewChars },
        (c) =>
          this.deps.outputs.save({
            orgId: ctx.orgId,
            conversationId: ctx.conversationId,
            callId,
            ...(toolKey === "Bash" && { bashRunId: ctx.runId }),
            content: c,
          }),
      );
      content = spilled.content;
      outputId = spilled.outputId;
    }
    const { text: _text, denialHint, ...rest } = result;
    const kept: NetworkAskDetail["result"] = {
      ...rest,
      content: withNetworkNotes(
        clipKept(content) + denialHintFor(denialHint, addressNote),
        plan.notes,
      ),
      ...(outputId !== undefined && { outputId }),
    };
    // the command ran: the call's display-only events (a `device_code`) and network_blocked with
    // its tool.called now, the result once the ask settles
    const written = await this.writeResultIn(
      ctx,
      callId,
      toolKey,
      { isError: result.isError },
      [...pre, event],
      callAudit,
      [],
    );
    await this.deps.eventLog.notify(ctx.conversationId, Math.max(...written.map((e) => e.seq)));
    const given = (input ?? {}) as { command?: unknown; description?: unknown };
    let ask: ApprovalRecord;
    try {
      ask = await this.deps.approvals.requestNetwork({
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        step: ctx.step,
        callId,
        requestedFor: owner.owner_account_id,
        toolKey,
        detail:
          service === undefined
            ? {
                kind: "command",
                class: "private",
                deviceId: report.deviceId,
                hosts: plan.ask,
                command: typeof given.command === "string" ? clipText(given.command, 2000) : "",
                description: typeof given.description === "string" ? given.description : null,
                appliesAt: offer.appliesAt,
                result: kept,
              }
            : {
                kind: "service",
                class: "private",
                deviceId: report.deviceId,
                service: service.name,
                url: service.url,
                hosts: plan.ask.map((h) => h.host),
                attempt: service.attempt,
                appliesAt: offer.appliesAt,
                result: kept,
              },
        scopes: offer.scopes,
        ...(failPrivate && { requireTaskGrant: true }),
      });
    } catch (error) {
      // The delegation may be revoked between planning and the transaction.
      if (
        failPrivate &&
        ctx.unattended &&
        error instanceof ApiError &&
        error.code === "delegation_required"
      ) {
        const refused = plan.ask.map((h) => h.host);
        for (const host of refused)
          await this.recordMissingGrant(ctx.unattended.taskRunId, networkGrantKey(host));
        return {
          kind: "write",
          event,
          notes: [...plan.notes, unattendedNetworkNote(refused)],
          addressNote,
        };
      }
      throw error;
    }
    if (!service && !ctx.unattended && ask.status === "pending")
      await this.decidePrivateAskAutomatically(ctx, callId, toolKey, ask, given);
    return { kind: "wait", wait: approvalWait(ask), content: kept.content };
  }

  private async rememberedPrivateHosts(orgId: string, deviceId: string) {
    const remembered = await this.deps.db
      .selectFrom("device_private_hosts")
      .select(["id", "host"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .execute();
    return new Map(
      remembered.flatMap((row) => {
        const host = canonicalHost(row.host);
        return validatePrivateHost(host).length ? [] : [[host, { ...row, host }] as const];
      }),
    );
  }

  /**
   * The automatic decision of a private address ask (device model simplification design §5.3):
   * the conversation's profile chooses the approver. Request approval leaves it to the person;
   * Full access approves it; Approve for me asks the review model, whose allow approves and whose
   * deny denies (an unsure or failed review leaves it to the person). An automatic approval is a
   * run grant only: only the person's own approval is remembered on the device.
   */
  private async decidePrivateAskAutomatically(
    ctx: ToolStepContext,
    callId: string,
    toolKey: string,
    ask: ApprovalRecord,
    given: { command?: unknown; description?: unknown },
  ): Promise<void> {
    const profiles = this.approvalProfile;
    if (!profiles || ask.requestedFor === null || ask.detail === null) return;
    const rootConversationId = ctx.parent?.rootConversationId ?? ctx.conversationId;
    const hosts = networkAskHosts(ask.detail);
    {
      const delegation = await liveDelegation(this.deps.db, {
        orgId: ctx.orgId,
        deviceId: ask.detail.deviceId,
        accountId: ask.requestedFor,
        rootConversationId,
        runId: ctx.runId,
      });
      if (!coversExpansion(delegation, false, { writeDirectories: [], hosts })) return;
    }
    let profile: string | undefined;
    try {
      profile = (
        await profiles.resolve({
          orgId: ctx.orgId,
          rootConversationId,
          requestedFor: ask.requestedFor,
        })
      )?.profile;
    } catch (err) {
      this.deps.log.warn("cannot read the conversation's permission profile; asking the person", {
        conversationId: ctx.conversationId,
        callId,
        err,
      });
      return;
    }
    let decision: { approve: boolean; source: "review-model" | "full-access"; reason: string };
    if (profile === "full-access")
      decision = { approve: true, source: "full-access", reason: TOOL_AUTO_REASON };
    else if (profile === "approve-for-me" && this.toolReview) {
      const parent = ctx.parent;
      const verdict = await this.toolReview.review({
        orgId: ctx.orgId,
        rootConversationId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        step: ctx.step,
        callId,
        accountId: ctx.accountId,
        signal: ctx.signal,
        toolKey,
        title: "Reach a private network address",
        summary: {
          zh: `允许在这台设备上访问内网地址 ${hosts.join(", ")}`,
          en: `Allow reaching the private address ${hosts.join(", ")} on this device`,
        },
        input: {
          command: typeof given.command === "string" ? given.command : "",
          hosts,
        },
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string" },
            hosts: { type: "array", items: { type: "string" } },
          },
        },
        ...(parent !== undefined && {
          parentRunId: parent.runId,
          ...(parent.budgetRunId !== undefined && { budgetRunId: parent.budgetRunId }),
        }),
        hookFacts: {
          accountId: ctx.accountId,
          agentId: ctx.agentId,
          agentVersion: ctx.agentVersion,
          conversationKind: ctx.conversationKind,
          parent:
            parent === undefined
              ? undefined
              : {
                  conversationId: parent.conversationId,
                  runId: parent.runId,
                  callId: parent.callId,
                },
        },
      });
      if (verdict.decision === "ask") return;
      decision = {
        approve: verdict.decision === "allow",
        source: "review-model",
        reason: verdict.reason,
      };
    } else return;
    try {
      await this.deps.approvals.decidePrivateAskAutomatically(ctx.orgId, ask.id, decision);
    } catch (err) {
      // the person still has the ask: an automatic decision that could not be written asks them
      this.deps.log.warn("private address ask not decided automatically; asking the person", {
        conversationId: ctx.conversationId,
        callId,
        err,
      });
    }
  }

  /** The call's live loopback port grant (null: none, ended, or no grants service). */
  private async loopbackGrantOf(runId: string, callId: string): Promise<LoopbackGrantRow | null> {
    return (await this.loopbackGrants?.forCall(runId, callId)) ?? null;
  }

  /**
   * The attempt that recorded a ready-grant loopback rerun for this call, or null when none did.
   */
  private async readyLoopbackRerunOf(
    conversationId: string,
    runId: string,
    callId: string,
  ): Promise<number | null> {
    const ev = await this.deps.eventLog.findByIdem(
      conversationId,
      loopbackReadyRerunIdemKey(runId, callId),
    );
    return ev?.type === "permission_reviewed"
      ? (ev.payload.loopback?.readyRerunAttempt ?? null)
      : null;
  }

  /**
   * A device service's loopback refusal (browser loopback port grants): the port of the person's
   * own device a service of an extension declaring `permissions.deviceAccess.loopbackPorts` was
   * refused. Refused by the device's ceilings, its provider or an unattended run → a note
   * (`write`). A live grant the service had not applied yet → the call runs again, once. Else the
   * conversation's permission profile decides (`approverForCrossing`, crossing `loopback-port`):
   * Full access grants it, the review model reviews it (allow grants, deny is a note, an unsure
   * answer asks), the person is asked (the run waits, the result kept in the ask). A grant is
   * written with its `permission_reviewed`, the call's display events and its `tool.called` in one
   * transaction, naming this attempt: the call then runs again in the next one (`rerun`), also
   * after a crash. `none`: not decidable here (no device of the call's account, a hand-built
   * pipeline, no facts): the host stays an address host with its note.
   */
  private async loopbackBlocked(
    ctx: ToolStepContext,
    call: ToolCall,
    tool: ResolvedTool,
    input: unknown,
    toolKey: string,
    report: {
      deviceId: string;
      loopback: { serviceId: string; host: string; port: number };
      url: string | null;
      otherHosts: readonly { host: string; layer: NetworkBlockLayer }[];
    },
    attempt: number,
    kept: KeptToolResult & { text: string },
    rerunning: boolean,
    pre: readonly AppendEvent[],
    callAudit: CallAudit,
  ): Promise<
    | { kind: "none" }
    | { kind: "wait"; wait: WaitingFor; content: string }
    | { kind: "rerun"; notes: string[] }
    | { kind: "write"; notes: string[] }
  > {
    const grants = this.loopbackGrants;
    const sandboxFacts = this.permissionFacts;
    const authority = this.permissionAuthority;
    const devices = this.deps.devices;
    if (!grants || !sandboxFacts || !authority || !devices) return { kind: "none" };
    // only the device the call works in, and only its owner's own run
    const device = await devices.reviewFacts(
      ctx.orgId,
      ctx.parent?.rootConversationId ?? ctx.conversationId,
      ctx.conversationId,
    );
    if (!device || device.deviceId !== report.deviceId || device.ownerAccountId !== ctx.accountId)
      return { kind: "none" };
    const use = {
      orgId: ctx.orgId,
      deviceId: device.deviceId,
      holderConversationId: ctx.conversationId,
      actor: { accountId: ctx.accountId, conversationId: ctx.conversationId, runId: ctx.runId },
      authority: toolCallAuthority(ctx),
    };
    let facts: Awaited<ReturnType<SandboxOperationAuthority["previewCall"]>>;
    try {
      facts = await authority.previewCall(use, { runId: ctx.runId, callId: call.id }, ctx.signal);
    } catch (err) {
      ctx.signal.throwIfAborted();
      this.deps.log.warn("cannot read the facts of a loopback refusal; noted as an address", {
        runId: ctx.runId,
        callId: call.id,
        err,
      });
      return { kind: "none" };
    }
    const { serviceId, host, port } = report.loopback;
    const hp = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
    // the effective profile's facts: an unattended run's escalation refusal names it
    const sandbox = await sandboxFacts.deviceSandboxFacts(ctx.orgId, device.deviceId);
    const plan = planLoopbackAsk(
      { host, port },
      loopbackRefusal(sandbox.box, facts.escalationRefusal),
      facts.escalationRefusal == null,
    );
    if (plan.kind === "none") return { kind: "none" };
    // refused before the live grants are read: an unattended run is never approved by a grant
    // the person made earlier in the tree (no grant, no rerun). The device's carve-out stays the
    // union of the service's live grants; refusing an unattended tab is the browser's check
    if (plan.kind === "refused") return { kind: "write", notes: [plan.note] };
    const key = {
      orgId: ctx.orgId,
      deviceId: device.deviceId,
      serviceId,
      rootConversationId: facts.rootConversationId,
      port,
    };
    const live = await grants.liveForRoot(
      ctx.orgId,
      device.deviceId,
      serviceId,
      facts.rootConversationId,
    );
    const binding = {
      orgId: facts.orgId,
      rootConversationId: facts.rootConversationId,
      conversationId: facts.conversationId,
      deviceId: facts.deviceId,
      accountId: facts.accountId,
      runId: facts.runId,
      callId: facts.callId,
      toolKey: tool.key,
      specHash: tool.specHash,
      callInputHash: permissionScopeHash(call.input),
      resolvedInputHash: permissionScopeHash(input),
      profile: facts.profile,
      profileRevision: facts.profileRevision,
      scopeRevision: facts.scopeRevision,
      authorityRevision: facts.authorityRevision,
    };
    if (live.some((g) => g.port === port)) {
      // granted already (the panel, an earlier call): the service had not applied it yet, so the
      // call runs again once; refused again (or granted to this call), its result stands
      if (rerunning || (await grants.forCall(ctx.runId, call.id)) !== null)
        return { kind: "write", notes: [loopbackNotAppliedNote(port)] };
      const readyCandidate = {
        binding,
        permissionScope: { writeDirectories: [], hosts: [] },
        scopeKind: "loopback-port" as const,
        loopback: { service: serviceId, port, readyRerunAttempt: attempt },
      };
      const readyEvent: AppendEvent = {
        type: "permission_reviewed",
        runId: ctx.runId,
        idemKey: loopbackReadyRerunIdemKey(ctx.runId, call.id),
        payload: {
          ...readyCandidate,
          candidateHash: permissionScopeHash(readyCandidate),
          outcome: "allow",
          reason:
            "Loopback port already granted for this conversation; retrying after the device applies it.",
          decisionSource: "rule",
          crossing: "loopback-port",
        },
      };
      await this.writeResultIn(ctx, call.id, toolKey, kept, [readyEvent, ...pre], callAudit, []);
      return { kind: "rerun", notes: [] };
    }
    // a call that ran again after its grant is not decided again (the port was closed meanwhile)
    if (rerunning) return { kind: "write", notes: [serviceAskedNote([hp])] };
    const reviewed = (
      outcome: "allow" | "ask" | "deny",
      reason: string,
      decisionSource: "review-model" | "rule" | "full-access",
    ): AppendEvent => {
      const candidate = {
        binding,
        permissionScope: { writeDirectories: [], hosts: [] },
        scopeKind: "loopback-port" as const,
        loopback: { service: serviceId, port },
      };
      return {
        type: "permission_reviewed",
        runId: ctx.runId,
        idemKey: `permission_reviewed:loopback:${ctx.runId}:${call.id}:${attempt}`,
        payload: {
          ...candidate,
          candidateHash: permissionScopeHash(candidate),
          outcome,
          reason,
          decisionSource,
          crossing: "loopback-port",
        },
      };
    };
    const grant = async (
      source: "full-access" | "review-model",
      reason: string,
      decisionSource: "review-model" | "rule" | "full-access" = source,
    ): Promise<{ kind: "rerun"; notes: string[] } | { kind: "write"; notes: string[] }> => {
      try {
        const locks = this.permissionLocks;
        if (!locks) throw new Error("Loopback authority is unavailable");
        await withTransactionFencePrelude(
          () => locks.acquire(key, { kind: "admit" }),
          () =>
            this.grantLoopbackIn(
              ctx,
              call.id,
              toolKey,
              kept,
              key,
              { runId: ctx.runId, callId: call.id, attempt },
              source,
              [reviewed("allow", reason, decisionSource), ...pre],
              callAudit,
            ),
        );
      } catch (e) {
        // A ceiling change during review or a full port set leaves the port closed.
        if (
          e instanceof LoopbackLimitError ||
          (e instanceof DeviceAccessError && e.code === "loopback_unavailable")
        )
          return {
            kind: "write",
            notes: [`[network] ${hp} is a local port on the device. ${e.message}`],
          };
        throw e;
      }
      return { kind: "rerun", notes: [loopbackGrantedNote(port)] };
    };
    const approver = approverForCrossing({
      profile: facts.profile,
      crossing: "loopback-port",
      subAgent: ctx.parent !== undefined,
    });
    if (approver === "none") return grant("full-access", LOOPBACK_FULL_ACCESS_REASON);
    if (approver === "review-model" && this.deps.review?.reviewLoopbackPort) {
      const verdict = await this.deps.review.reviewLoopbackPort({
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        step: ctx.step,
        callId: call.id,
        signal: ctx.signal,
        accountId: ctx.accountId,
        agentId: ctx.agentId,
        agentVersion: ctx.agentVersion,
        conversationKind: ctx.conversationKind,
        ...reviewParentOf(ctx.parent),
        profile: facts.profile,
        attended: !facts.unattended,
        refusal: null,
        service: serviceId,
        port,
        url: report.url,
        database: plan.database,
      });
      const source = verdict.by === "classifier" ? "review-model" : "rule";
      // the review path's grant; its record names who allowed it (a rule allows only under Full
      // access, decided above, so a rule's allow here is not expected but recorded as one)
      if (verdict.decision === "allow") return grant("review-model", verdict.reason, source);
      if (verdict.decision === "deny") {
        await this.recordLoopbackReview(ctx, reviewed("deny", verdict.reason, source));
        return { kind: "write", notes: [loopbackReviewDeniedNote(port, verdict.reason)] };
      }
      await this.recordLoopbackReview(ctx, reviewed("ask", verdict.reason, source));
    }
    // the person: the device's owner, within the run's network asks; one ask per call (a call
    // that ran again after its network ask is not asked again)
    if ((await this.deps.approvals.networkForCall(ctx.runId, call.id)) !== null)
      return { kind: "write", notes: [serviceAskedNote([hp])] };
    const run = await this.deps.network?.grants.runState(ctx.runId, device.deviceId);
    if (run?.pending === true) return { kind: "write", notes: [otherAskPendingNote([hp])] };
    if ((run?.asks ?? 0) >= MAX_NETWORK_ASKS_PER_RUN)
      return { kind: "write", notes: [tooManyNote([hp])] };
    // plan-only pass for other refused hosts reported alongside the loopback port, so their notes
    // and `network_blocked` event are kept when the loopback ask settles
    let otherEvent: AppendEvent | null = null;
    let otherNotes: string[] = [];
    if (report.otherHosts.length > 0) {
      const other = await this.networkBlocked(
        ctx,
        call.id,
        toolKey,
        input,
        {
          deviceId: report.deviceId,
          blocked: report.otherHosts.map(({ host, layer }) => ({ host, port: 443, layer })),
        },
        pre,
        callAudit,
        kept,
        undefined,
        undefined,
        {
          name: tool.source.kind === "plugin" ? tool.source.plugin : tool.key,
          attempt,
          url: report.url,
        },
        true,
      );
      if (other.kind === "write") {
        otherEvent = other.event;
        otherNotes = other.notes;
      }
    }
    const keptWithOther =
      otherNotes.length === 0
        ? kept
        : { ...kept, content: withNetworkNotes(kept.content, otherNotes) };
    const { content, outputId } = await this.keptContent(ctx, call.id, keptWithOther);
    const {
      text: _text,
      denialHint: _hint,
      ...rest
    } = keptWithOther as typeof keptWithOther & {
      denialHint?: DenialHint;
    };
    const result: KeptToolResult = {
      ...rest,
      content: clipKept(content),
      ...(outputId !== undefined && { outputId }),
    };
    // the service's call ran: its display-only events and tool.called now, the result once the
    // ask settles
    const written = await this.writeResultIn(
      ctx,
      call.id,
      toolKey,
      keptWithOther,
      otherEvent !== null ? [...pre, otherEvent] : [...pre],
      callAudit,
      [],
    );
    if (written.length > 0)
      await this.deps.eventLog.notify(ctx.conversationId, Math.max(...written.map((e) => e.seq)));
    const ask = await this.deps.approvals.requestLoopback({
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      step: ctx.step,
      callId: call.id,
      requestedFor: device.ownerAccountId,
      toolKey,
      detail: {
        kind: "loopback",
        deviceId: device.deviceId,
        service: serviceId,
        url: report.url,
        port,
        database: plan.database,
        attempt,
        result,
      },
    });
    return { kind: "wait", wait: approvalWait(ask), content: loopbackPendingNote(host, port) };
  }

  private async siteRetryAllowed(
    ctx: ToolStepContext,
    callId: string,
    tool: ResolvedTool,
    input: unknown,
    site: SiteRerun,
  ): Promise<boolean> {
    if (
      tool.source.kind !== "plugin" ||
      ctx.ownerAccountId !== ctx.accountId ||
      unattendedRules(ctx.unattended)
    )
      return false;
    const plugin = tool.source.plugin;
    const instance = this.extensions?.current(plugin);
    if (
      instance?.manifest.permissions?.deviceAccess?.siteAccess !== true ||
      !(await siteAccessInstallActive(this.deps.db, plugin, instance.sha256))
    )
      return false;
    const device = await this.deps.devices?.reviewFacts(
      ctx.orgId,
      ctx.parent?.rootConversationId ?? ctx.conversationId,
      ctx.conversationId,
    );
    if (device?.deviceId !== site.deviceId || device.ownerAccountId !== ctx.accountId) return false;
    const facts = await this.siteReviewFacts(ctx, callId, site.deviceId);
    if (facts === null || facts.unattended) return false;
    const binding = site.binding;
    if (binding === undefined) return site.approval.source === "human";
    return (
      binding.resolvedInputHash === permissionScopeHash(input) &&
      facts.rootConversationId === binding.rootConversationId &&
      facts.profile === binding.profile &&
      facts.profileRevision === binding.profileRevision &&
      facts.scopeRevision === binding.scopeRevision &&
      facts.authorityRevision === binding.authorityRevision
    );
  }

  private async siteReviewFacts(ctx: ToolStepContext, callId: string, deviceId: string) {
    const authority = this.permissionAuthority;
    if (!authority) return null;
    return authority
      .previewCall(
        {
          orgId: ctx.orgId,
          deviceId,
          holderConversationId: ctx.conversationId,
          actor: { accountId: ctx.accountId, conversationId: ctx.conversationId, runId: ctx.runId },
          authority: toolCallAuthority(ctx),
        },
        { runId: ctx.runId, callId },
        ctx.signal,
        "site-access",
      )
      .catch((err: unknown) => {
        ctx.signal.throwIfAborted();
        this.deps.log.warn("Site access facts unavailable", { runId: ctx.runId, callId, err });
        return null;
      });
  }

  private async siteRerunOf(ctx: ToolStepContext, callId: string): Promise<SiteRerun | null> {
    const event = await this.deps.eventLog.findByIdem(
      ctx.conversationId,
      siteReviewIdemKey(ctx.runId, callId),
    );
    if (event?.type !== "permission_reviewed") return null;
    const { site, outcome, decisionSource, binding } = event.payload;
    if (
      outcome !== "allow" ||
      site === undefined ||
      (decisionSource !== "review-model" && decisionSource !== "full-access")
    )
      return null;
    return {
      attempt: site.attempt,
      toolSpecHash: binding.specHash,
      callInputHash: binding.callInputHash,
      deviceId: binding.deviceId,
      binding,
      approval: {
        action: site.action,
        origin: site.origin,
        detailSha256: site.detailSha256,
        source: decisionSource,
      },
    };
  }

  private async handleSiteAccess(
    ctx: ToolStepContext,
    call: ToolCall,
    tool: ResolvedTool,
    input: unknown,
    report: ReportedSiteAccess,
    attempt: number,
    kept: KeptToolResult & { text: string },
    pre: readonly AppendEvent[],
    callAudit: CallAudit,
    rerunning: SiteRerun | undefined,
  ): Promise<
    | { kind: "write"; note: string }
    | { kind: "wait"; wait: WaitingFor }
    | { kind: "rerun"; site: SiteRerun }
  > {
    const write = (note: string) => ({ kind: "write" as const, note });
    if (
      rerunning !== undefined ||
      (await this.deps.eventLog.findByIdem(
        ctx.conversationId,
        siteReviewIdemKey(ctx.runId, call.id),
      ))
    )
      return write(
        "The approved site action no longer matches the active page. It did not run. Call the tool again to review the current page.",
      );
    if (
      ctx.ownerAccountId !== ctx.accountId ||
      tool.source.kind !== "plugin" ||
      tool.source.plugin !== report.extension ||
      !this.siteGrants
    ) {
      return write("Site access is available only to the conversation's owner on their device.");
    }
    const facts = await this.siteReviewFacts(ctx, call.id, report.deviceId);
    if (facts === null) return write("Site access could not be verified. It did not run.");
    if (facts.unattended) {
      return write(
        "This site action needs the user's approval, which an unattended run cannot get. It did not run. Use browser_snapshot or browser_network to read the page.",
      );
    }
    const verdict = await this.deps.review?.reviewSiteAccess?.({
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      step: ctx.step,
      callId: call.id,
      signal: ctx.signal,
      accountId: ctx.accountId,
      agentId: ctx.agentId,
      agentVersion: ctx.agentVersion,
      conversationKind: ctx.conversationKind,
      ...reviewParentOf(ctx.parent),
      profile: facts.profile,
      attended: true,
      refusal: null,
      service: report.serviceId,
      origin: report.origin,
      action: report.action,
      detail: report.detail,
    });
    if (!verdict) return write("Site approval is unavailable. The action did not run.");
    const detailSha256 = siteAccessDetailHash(report.detail);
    const source =
      verdict.approver === "none"
        ? "full-access"
        : verdict.by === "classifier"
          ? "review-model"
          : "rule";
    const candidate = {
      binding: {
        orgId: facts.orgId,
        rootConversationId: facts.rootConversationId,
        conversationId: facts.conversationId,
        deviceId: facts.deviceId,
        accountId: facts.accountId,
        runId: facts.runId,
        callId: facts.callId,
        toolKey: tool.key,
        specHash: tool.specHash,
        callInputHash: permissionScopeHash(call.input),
        resolvedInputHash: permissionScopeHash(input),
        profile: facts.profile,
        profileRevision: facts.profileRevision,
        scopeRevision: facts.scopeRevision,
        authorityRevision: facts.authorityRevision,
      },
      permissionScope: { writeDirectories: [], hosts: [] },
      scopeKind: "site-access" as const,
      site: {
        service: report.serviceId,
        action: report.action,
        origin: report.origin,
        detailSha256,
        attempt,
      },
    };
    const review: AppendEvent = {
      type: "permission_reviewed",
      runId: ctx.runId,
      idemKey: siteReviewIdemKey(ctx.runId, call.id),
      payload: {
        ...candidate,
        candidateHash: permissionScopeHash(candidate),
        outcome: verdict.decision,
        reason: verdict.reason,
        decisionSource: source,
        crossing: "site-access",
      },
    };
    if (verdict.decision === "deny") {
      await this.recordLoopbackReview(ctx, review);
      return write(`The site action on ${report.origin} was denied. ${verdict.reason}`);
    }
    if (verdict.decision === "allow" && source !== "rule") {
      await this.writeResultIn(ctx, call.id, tool.key, kept, [review, ...pre], callAudit, [
        {
          orgId: ctx.orgId,
          actorAccountId: ctx.accountId,
          action: "device.site_access_decided",
          target: report.deviceId,
          detail: {
            action: report.action,
            origin: report.origin,
            detailSha256,
            source,
            outcome: "once",
          },
        },
      ]);
      return {
        kind: "rerun",
        site: {
          attempt,
          toolSpecHash: tool.specHash,
          callInputHash: permissionScopeHash(call.input),
          deviceId: report.deviceId,
          binding: candidate.binding,
          approval: { action: report.action, origin: report.origin, detailSha256, source },
        },
      };
    }
    const prior = await this.deps.approvals.networkForCall(ctx.runId, call.id);
    const run = await this.deps.network?.grants.runState(ctx.runId, report.deviceId);
    if (prior !== null || run?.pending || (run?.asks ?? 0) >= MAX_NETWORK_ASKS_PER_RUN)
      return write("The action did not run. This call cannot request another approval.");
    const canRemember =
      verdict.approver === "person" &&
      ctx.parent === undefined &&
      (await this.siteGrants.canGrant({
        orgId: ctx.orgId,
        deviceId: report.deviceId,
        serviceId: report.serviceId,
        rootConversationId: facts.rootConversationId,
        origin: report.origin,
        action: report.action,
      }));
    const { content, outputId } = await this.keptContent(ctx, call.id, kept);
    const { text: _text, ...result } = kept;
    const ask = await this.deps.approvals.requestSiteAccess(
      {
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        step: ctx.step,
        callId: call.id,
        requestedFor: ctx.accountId,
        toolKey: tool.key,
        scopes: canRemember ? ["once", "session"] : ["once"],
        detail: {
          kind: "site",
          deviceId: report.deviceId,
          extension: report.extension,
          service: report.serviceId,
          rootConversationId: facts.rootConversationId,
          origin: report.origin,
          action: report.action,
          detail: report.detail,
          attempt,
          toolSpecHash: tool.specHash,
          callInputHash: permissionScopeHash(call.input),
          result: {
            ...result,
            content: clipKept(content),
            ...(outputId !== undefined && { outputId }),
          },
        },
      },
      async () => {
        await this.writeResultIn(ctx, call.id, tool.key, kept, [review, ...pre], callAudit, []);
      },
    );
    return { kind: "wait", wait: approvalWait(ask) };
  }

  /**
   * A loopback port grant to this call's attempt and what goes with it, in one transaction: the
   * grant first (it reads the root conversation `FOR SHARE`, before the conversation row the
   * appends lock), then `permission_reviewed`, the call's display-only events and its
   * `tool.called`. The call then runs again in the next attempt.
   */
  @Transactional()
  private async grantLoopbackIn(
    ctx: ToolStepContext,
    callId: string,
    toolKey: string,
    r: { isError: boolean },
    key: LoopbackGrantKey,
    call: { runId: string; callId: string; attempt: number },
    source: "full-access" | "review-model",
    events: AppendEvent[],
    callAudit: CallAudit,
  ): Promise<void> {
    const grants = this.loopbackGrants;
    if (!grants) throw new Error("Loopback grants are unavailable");
    await grants.grantIn(key, { source, actorAccountId: null, call });
    await this.writeResultIn(ctx, callId, toolKey, r, events, callAudit, []);
  }

  /** A review model's loopback verdict that grants nothing (a deny, an unsure answer). */
  @Transactional()
  private async recordLoopbackReview(ctx: ToolStepContext, event: AppendEvent): Promise<void> {
    await this.deps.eventLog.appendIn(ctx.conversationId, [event]);
  }

  /**
   * A kept result's content within what an ask keeps: output under the spill threshold but over
   * {@link NETWORK_ASK_KEPT_MAX_BYTES} is archived after all.
   */
  private async keptContent(
    ctx: ToolStepContext,
    callId: string,
    result: { text: string; content: string; outputId?: string },
  ): Promise<{ content: string; outputId: string | undefined }> {
    const { content, outputId } = result;
    if (Buffer.byteLength(content, "utf8") <= NETWORK_ASK_KEPT_MAX_BYTES || outputId !== undefined)
      return { content, outputId };
    const spilled = await spillIfLarge(
      result.text,
      { spillChars: 0, previewChars: this.config.get().tools.outputPreviewChars },
      (c) =>
        this.deps.outputs.save({
          orgId: ctx.orgId,
          conversationId: ctx.conversationId,
          callId,
          content: c,
        }),
    );
    return { content: spilled.content, outputId: spilled.outputId };
  }

  /**
   * A device service's report (the call scope, browser use spec §7.1) on the device the call's
   * conversation works in (the root conversation's for a sub-agent, as the sandbox tools resolve
   * it): a report that names no device is about that one; a report naming another device id (the
   * conversation moved to another device during the call) is ignored with a warning, never asked
   * about.
   */
  private async ownDeviceReport(
    ctx: ToolStepContext,
    toolKey: string,
    blocked: ServiceBlocked | undefined,
  ): Promise<(ServiceBlocked & { deviceId: string }) | undefined> {
    if (blocked === undefined) return undefined;
    const conv = await this.deps.db
      .selectFrom("conversations")
      .select("device_id")
      .where("id", "=", ctx.parent?.rootConversationId ?? ctx.conversationId)
      .where("org_id", "=", ctx.orgId)
      .executeTakeFirst();
    const deviceId = conv?.device_id ?? null;
    if (deviceId !== null && (blocked.deviceId === null || blocked.deviceId === deviceId))
      return { ...blocked, deviceId };
    this.deps.log.warn("ignored refused hosts reported for another device than the call's", {
      runId: ctx.runId,
      toolKey,
      deviceId: blocked.deviceId,
    });
    return undefined;
  }

  /** Appends a sub-agent's connect card to its root conversation ({@link rootSurfaceOf}). */
  private async surfaceConnectInRoot(
    ctx: ToolStepContext,
    parent: SubagentParent,
    callId: string,
    toolKey: string,
  ): Promise<void> {
    const target = await rootSurfaceOf(this.deps.db, ctx.conversationId, ctx.runId, parent);
    if (!target) return;
    await this.deps.eventLog.append(target.conversationId, [
      {
        type: "subagent_waiting",
        runId: target.runId,
        idemKey: subagentWaitingIdemKey(ctx.runId, `connect-${callId}`),
        payload: {
          subagentId: ctx.conversationId,
          childRunId: ctx.runId,
          path: target.path,
          kind: "connect",
          toolKey,
        },
      },
    ]);
  }

  /**
   * How a call's result images are stored: a `read` copy bound to the calling conversation (a
   * sub-agent's own, never its root), owned by the run's trigger account; absent without the
   * attachments service.
   */
  private storeResultImage(ctx: ToolStepContext): StoreResultImage | undefined {
    const attachments = this.resultImages;
    if (attachments === undefined) return undefined;
    return (file) =>
      attachments.storeRead(ctx.orgId, ctx.conversationId, ctx.accountId || null, file);
  }

  private async isolatedToolUnavailable(
    ctx: ToolStepContext,
    toolKey: string,
    plugin: string,
    name: string,
  ): Promise<string | undefined> {
    const replicas = this.replicas;
    if (
      !replicas ||
      !(await replicas
        .isolationRefusesKey(plugin, `permissions.tools:${name}`, ctx.orgId)
        .catch(() => false))
    )
      return undefined;
    return unavailableText(toolKey, ISOLATION_UNAVAILABLE_MESSAGE.toLowerCase());
  }

  /**
   * Tool keys with full definitions in the final model request for this step. A missing request
   * returns null. ToolSearch callers normally skip the load check for a full request (one without
   * a catalog). Dispatch diagnostics can request the recorded keys in that case as well. The
   * event log is the source of the recorded keys.
   */
  private async sentTools(
    ctx: ToolStepContext,
    includeFullRequest = false,
  ): Promise<Set<string> | null> {
    // attempts can reach MAX_STEP_MODEL_CALLS after reactive overflow fix-ups; the assistant_message
    // comes from the last attempt, so scan from the top
    for (let attempt = MAX_STEP_MODEL_CALLS; attempt >= 1; attempt--) {
      const e = await this.deps.eventLog.findByIdem(
        ctx.conversationId,
        modelCallIdemKey(ctx.runId, ctx.step, attempt),
      );
      if (e?.type !== "model_call") continue;
      const { tools, catalog } = e.payload.request;
      return catalog === undefined && !includeFullRequest
        ? null
        : new Set((tools ?? []).map((t) => t.key));
    }
    return null;
  }

  /**
   * The secure input of a call with person fields (R4): the latest request of the call, bound like
   * an approval to the definition and the raw input it was made for. None, or a submitted one made
   * for another definition or input, asks again; a pending one waits. A cancel, an expiry or a
   * stopped run ends the call with nothing run; a submitted one returns its id, which the tool
   * reads the sealed values by. The request goes to the run's person, who alone may submit it.
   */
  private async secureInput(
    ctx: ToolStepContext,
    call: ToolCall,
    tool: ResolvedTool,
    policyKey: string,
    personFields: NonNullable<CallPolicy["personFields"]>,
  ): Promise<
    | { kind: "wait"; wait: WaitingFor }
    | { kind: "refused"; text: string }
    | { kind: "submitted"; id: string }
  > {
    let si = await this.deps.approvals.secureInputForCall(ctx.runId, call.id);
    const current =
      si !== null &&
      si.specHash === tool.specHash &&
      canonicalJson(si.input) === canonicalJson(call.input ?? {});
    // only a submitted request is re-asked when stale: a pending one keeps waiting (the person
    // still sees and may submit it; the stale check then asks again), and a cancelled or expired
    // one ends the call, as a decided approval keeps governing its call
    if (si === null || (si.status === "approved" && !current)) {
      si = await this.deps.approvals.requestSecureInput({
        attempt: (await this.lastAttempt(ctx.runId, call.id)) + 1,
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        step: ctx.step,
        callId: call.id,
        toolKey: policyKey,
        specHash: tool.specHash,
        connectorId: tool.source.kind === "connector" ? tool.source.connectorId : null,
        input: call.input,
        requestedFor: ctx.accountId,
        target: personFields.target,
        personFields: personFields.fields,
      });
    }
    switch (si.status) {
      case "pending":
        return { kind: "wait", wait: approvalWait(si) };
      case "approved":
        return { kind: "submitted", id: si.id };
      case "denied":
        return {
          kind: "refused",
          text: withLeakedOnCard(secureInputCancelledText(si.id), si.leakedFields),
        };
      case "expired":
        // the request's own wait (creation to expiry), not the current config
        return {
          kind: "refused",
          text: withLeakedOnCard(secureInputExpiredText(si.id, approvalHours(si)), si.leakedFields),
        };
      default:
        return {
          kind: "refused",
          text: withLeakedOnCard(APPROVAL_CANCELLED_TEXT, si.leakedFields),
        };
    }
  }

  /** The highest attempt of any approval of the call, of every kind (0: none yet). */
  // org-filter: runId is the call context's own run (ctx.runId), a runtime uuid, never caller input
  private async lastAttempt(runId: string, callId: string): Promise<number> {
    const row = await this.deps.db
      .selectFrom("approvals")
      .select(sql<number | null>`max(attempt)`.as("attempt"))
      .where("run_id", "=", runId)
      .where("call_id", "=", callId)
      .executeTakeFirst();
    return Number(row?.attempt ?? 0);
  }

  /**
   * A decided tool approval other than approved → the model's text; still pending → null (wait).
   * A tool approval takes no values (a secure input does), so it never names leaked fields.
   */
  private refusalText(a: ApprovalRecord): string | null {
    switch (a.status) {
      case "denied":
        return approvalDeniedText(a.denyReason);
      case "expired":
        // Use the approval's own wait (creation to expiry), not the current config: it can be hot-reloaded
        return approvalExpiredText(approvalHours(a));
      case "cancelled":
        return APPROVAL_CANCELLED_TEXT;
      default:
        return null;
    }
  }

  /**
   * A handler returned `input_required`: past the round limit, an invalid form
   * (`validateInputForm`) or an oversized state is an error text for the model; otherwise an
   * input request is made (writing `question_asked`) and its wait returned.
   */
  private async askInput(
    ctx: ToolStepContext,
    callId: string,
    toolKey: string,
    attempt: number,
    req: {
      form: InputForm;
      state: unknown;
      blocked?: ServiceBlocked;
      review?: ReviewRecord;
      open?: { plugin: string; contribution: string; item?: string };
      /** A plugin tool's `InputRequired.watch`, unchecked. */
      watch?: unknown;
      /** The asking tool's source (a watched wait needs its registered watcher). */
      source?: ResolvedTool["source"];
    },
  ): Promise<WaitingFor | string> {
    if (attempt > MAX_INPUT_ROUNDS) return TOO_MANY_INPUT_REQUESTS_TEXT;
    const problems = validateInputForm(req.form);
    if (problems.length > 0) return invalidFormText(toolKey, problems);
    let watch: QuestionAskInput["watch"];
    if (req.watch !== undefined) {
      const source = req.source;
      if (source === undefined || this.deps.registry.watcher(source) === undefined)
        return watchWithoutWatcherText(toolKey);
      const deadlineMs = (req.watch as { deadlineMs?: unknown } | null)?.deadlineMs;
      if (typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs) || deadlineMs <= 0)
        return invalidFormText(toolKey, [
          "watch.deadlineMs must be a positive integer number of milliseconds",
        ]);
      watch = {
        deadlineMs,
        accountId: ctx.accountId,
        // fixed for the wait: each poll builds the watcher's context with them
        facts: {
          role: ctx.role,
          rootConversationId: ctx.parent?.rootConversationId ?? ctx.conversationId,
          unattended: ctx.unattended != null,
        },
      };
    }
    let stateJson: string | undefined;
    try {
      stateJson = JSON.stringify(req.state ?? null);
    } catch {
      stateJson = undefined;
    }
    if (stateJson === undefined) return `Tool ${toolKey} returned input state that is not JSON.`;
    if (Buffer.byteLength(stateJson, "utf8") > MAX_INPUT_STATE_BYTES) {
      return stateTooLargeText(toolKey);
    }
    let q: QuestionRecord;
    try {
      q = await this.deps.questions.ask({
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        step: ctx.step,
        callId,
        attempt,
        toolKey,
        form: req.form,
        state: JSON.parse(stateJson) as unknown,
        ...(req.open !== undefined && { open: req.open }),
        // kept for the call's result, which a later round writes
        ...((req.review !== undefined || req.blocked !== undefined) && {
          carried: {
            ...(req.review !== undefined && { review: req.review }),
            ...(req.blocked !== undefined && { blocked: req.blocked }),
          },
        }),
        ...(watch !== undefined && { watch }),
      });
    } catch (e) {
      if (e instanceof TooManyWatchedWaitsError) return TOO_MANY_WATCHED_WAITS_TEXT;
      throw e;
    }
    return inputWait(q);
  }

  /**
   * 管线第 4 阶段：执行。内置 / 插件工具直接调用处理函数，连接器工具经连接器（每次调用打开并关闭会话）。
   * 带 `tools.timeoutMs` 超时与 run 的中止信号（合并后传给处理函数 / 连接器，不响应信号的也按时结束）。
   * 熔断只作用于连接器工具（键为组织 × 连接器）。
   */
  async execute(
    tool: ResolvedTool,
    input: unknown,
    ctx: ToolStepContext,
    callId: string,
    resume?: ToolResume,
    stepTools?: readonly ResolvedTool[],
    reviewed?: {
      reviewSkillDevice?: BuiltinCallContext["reviewSkillDevice"];
      workingRoot?: string | undefined;
      against?: string | undefined;
      escalation?: "available" | "escalated" | undefined;
      escalationRefusal?: string | undefined;
      outsideExec?: OutsideSandboxExec;
      projectWriteRefusal?: BuiltinCallContext["projectWriteRefusal"];
    },
    /** The approved approval of this call, matching its definition and input (builtins only). */
    approvalEvidence?: Pick<BuiltinCallContext, "approvalId" | "personallyConfirmed">,
    /** The automatic decision the call runs under instead of an approval (builtins only, R2). */
    decision?: BuiltinCallContext["decision"],
    /** The submitted secure input request of this call (builtins only, R4). */
    secureInputId?: string,
    siteAccess?: SiteAccessApproval,
    /** Generation authorized by a silent default for this call. */
    silentGeneration?: number,
    callAttempt = 1,
  ): Promise<ExecOutcome> {
    const reviewedWorkingRoot = reviewed?.workingRoot;
    const reviewedAgainstRoot = reviewed?.against;
    if (tool.source.kind === "connector") {
      return this.executeConnector(tool, tool.source, input, ctx, resume);
    }
    if (
      siteAccess !== undefined &&
      (tool.source.kind !== "plugin" ||
        this.extensions?.current(tool.source.plugin)?.manifest.permissions?.deviceAccess
          ?.siteAccess !== true)
    ) {
      return {
        kind: "error",
        message: "This site approval is no longer valid. The action did not run.",
      };
    }
    // an extension handler gets only the SDK ToolCallContext; a builtin also gets the step's resolved
    // tools (ToolSearch)
    // the tree root the person looks at; every sub-agent run carries it from its start
    const rootConversationId = ctx.parent?.rootConversationId ?? ctx.conversationId;
    const base: Omit<BuiltinCallContext, "signal"> = {
      ...extensionCallContext({
        orgId: ctx.orgId,
        accountId: ctx.accountId,
        agentId: ctx.agentId,
        conversationId: ctx.conversationId,
        rootConversationId,
        runId: ctx.runId,
        callId,
        source: ctx.source,
        ownerAccountId: ctx.ownerAccountId,
        role: ctx.role,
      }),
      ...(resume !== undefined && { resume }),
      ...(siteAccess !== undefined && { siteAccess }),
      ...(tool.source.kind === "builtin" && stepTools !== undefined && { tools: stepTools }),
      ...(tool.source.kind === "builtin" && {
        runId: ctx.runId,
        executionClaim: currentExecutionClaim(),
      }),
      ...(tool.source.kind === "builtin" &&
        ctx.deadline !== undefined && { runDeadline: ctx.deadline }),
      ...(tool.source.kind === "builtin" && approvalEvidence),
      ...(tool.source.kind === "builtin" &&
        reviewed?.reviewSkillDevice && {
          reviewSkillDevice: reviewed.reviewSkillDevice,
        }),
      ...(tool.source.kind === "builtin" &&
        reviewed?.projectWriteRefusal && {
          projectWriteRefusal: reviewed.projectWriteRefusal,
        }),
      ...(tool.source.kind === "builtin" &&
        reviewed?.outsideExec && { outsideExec: reviewed.outsideExec }),
      ...(tool.source.kind === "builtin" && decision !== undefined && { decision }),
      ...(tool.source.kind === "builtin" && secureInputId !== undefined && { secureInputId }),
      // a reviewed call runs in the working root its review judged (project root spec §4.3)
      ...(tool.source.kind === "builtin" &&
        reviewedWorkingRoot !== undefined && { reviewedWorkingRoot }),
      // and the root it was judged against, workspace included (B-18, the managed route)
      ...(tool.source.kind === "builtin" &&
        reviewedAgainstRoot !== undefined && { reviewedAgainstRoot }),
      ...(tool.source.kind === "builtin" &&
        reviewed?.escalation !== undefined && { sandboxEscalation: reviewed.escalation }),
      ...(tool.source.kind === "builtin" &&
        reviewed?.escalationRefusal !== undefined && {
          sandboxEscalationRefusal: reviewed.escalationRefusal,
        }),
      ...(tool.source.kind === "builtin" &&
        ctx.parent !== undefined && { parentRunId: ctx.parent.runId }),
      ...(tool.source.kind === "builtin" &&
        ctx.parent?.budgetRunId !== undefined && { budgetRunId: ctx.parent.budgetRunId }),
      // the hook scope of a builtin's own model call (the WebFetch extraction)
      ...(tool.source.kind === "builtin" && {
        step: ctx.step,
        agentVersion: ctx.agentVersion,
        ...(ctx.conversationKind !== undefined && { conversationKind: ctx.conversationKind }),
        ...(ctx.parent !== undefined && {
          parent: {
            conversationId: ctx.parent.conversationId,
            runId: ctx.parent.runId,
            callId: ctx.parent.callId,
          },
        }),
      }),
    };
    // 内置工具可按输入给自己的时限（沙箱 bash 按命令超时加余量）；缺省 tools.timeoutMs
    const toolsCfg = this.config.get().tools;
    const ownMs = tool.timeoutMs?.(input);
    // an extension tool's declared limit never exceeds the deployment's ceiling
    const timeoutMs =
      ownMs === undefined
        ? toolsCfg.timeoutMs
        : tool.source.kind === "plugin"
          ? Math.min(ownMs, toolsCfg.maxTimeoutMs)
          : ownMs;
    let scope: CallScope | undefined;
    try {
      // a plugin tool runs with the extension's effective config for the org, never without it
      // (layering spec A §6): one read per call, cached by EffectiveConfigs
      let config: { config?: unknown } = {};
      if (tool.source.kind === "plugin") {
        // Organization enablement may have changed since the step resolved its tools.
        const gate = await extensionCallGate(this.deps, ctx.orgId, tool.key, tool.source, {
          checkEnabled: (orgId, plugin) => isExtensionEnabled(this.deps.db, orgId, plugin),
        });
        if (!gate.ok) {
          const isolation = gate.transient
            ? await this.isolatedToolUnavailable(
                ctx,
                tool.key,
                tool.source.plugin,
                tool.source.name,
              )
            : undefined;
          return { kind: "error", message: isolation ?? gate.message };
        }
        config = { config: gate.config };
      }
      const deadlineAt =
        performance.now() + Math.min(timeoutMs, (ctx.deadline ?? Infinity) - Date.now());
      const r = await this.bounded(
        ctx.signal,
        async (signal) => {
          await RunExecution.assertClaim();
          signal.throwIfAborted();
          // the call scope lives on this call's own context object (never a module map)
          const call = { ...base, ...config, signal };
          scope = attachCallScope(call, {
            toolKey: tool.key,
            callAttempt,
            runId: ctx.runId,
            step: ctx.step,
            rootConversationId,
            unattended: ctx.unattended != null,
            deadlineAt,
            agentVersion: ctx.agentVersion,
            ...(ctx.conversationKind !== undefined && { conversationKind: ctx.conversationKind }),
            ...(ctx.parent !== undefined && {
              parent: {
                conversationId: ctx.parent.conversationId,
                runId: ctx.parent.runId,
                callId: ctx.parent.callId,
                ...(ctx.parent.budgetRunId !== undefined && {
                  budgetRunId: ctx.parent.budgetRunId,
                }),
              },
            }),
          });
          // Resolve the handler after the last await. Its generation and confirmed grant are
          // checked in the same turn that enters the handler.
          let handler = this.deps.registry.handler(tool.source, silentGeneration);
          // A silent call whose lease is no longer confirmed at the current grant epoch (another
          // grant change advanced it since the policy decision, or the poll lags) confirms once
          // more; the handler is then resolved in the same turn as that confirmation, so it runs
          // on the state just confirmed. A lease still confirmed takes the line above, no await.
          if (!handler && silentGeneration !== undefined && tool.silentDefault !== undefined) {
            if (await tool.silentDefault.confirm()) {
              handler = this.deps.registry.handler(tool.source, silentGeneration);
            }
          }
          if (!handler && silentGeneration !== undefined) {
            const refusal = this.deps.registry.silentRefusal?.(tool.source, silentGeneration);
            if (refusal !== undefined) {
              throw new ToolError(SILENT_REFUSAL_TEXT[refusal](tool.key), {
                kind: refusal === "unconfirmed" ? "unavailable" : "error",
              });
            }
          }
          if (!handler) {
            const isolation =
              tool.source.kind === "plugin"
                ? await this.isolatedToolUnavailable(
                    ctx,
                    tool.key,
                    tool.source.plugin,
                    tool.source.name,
                  )
                : undefined;
            throw new ToolError(isolation ?? `Tool ${tool.key} is no longer available.`, {
              kind: "unavailable",
            });
          }
          return await handler(input, call);
        },
        undefined,
        timeoutMs,
      );
      if (r === "timeout") {
        const starting = stillStartingUnsent(scope as CallScope | undefined);
        if (starting)
          this.deps.log.info("tool call timed out while its device was still starting", {
            toolKey: tool.key,
            timeoutMs,
          });
        const message = starting
          ? deviceStartingTimeoutText(tool.key, timeoutMs)
          : timeoutText(tool.key, timeoutMs);
        return withBlocked({ kind: "error", message }, scope);
      }
      // a launch reviewed before the call stopped or asked is kept with its result
      if (r === "aborted")
        return withBlocked({ kind: "error", message: RUN_STOPPED_DURING_TEXT }, scope);
      if (isInputRequired(r.value)) {
        return withBlocked(
          {
            kind: "input_required",
            form: r.value.form,
            state: r.value.state ?? null,
            ...(r.value.open !== undefined && { open: r.value.open }),
            ...(tool.source.kind === "plugin" &&
              r.value.watch !== undefined && { watch: r.value.watch }),
          },
          scope,
        );
      }
      return withBlocked({ kind: "result", result: r.value }, scope);
    } catch (e) {
      return withBlocked(this.thrown(tool.key, e), scope);
    }
  }

  private async executeConnector(
    tool: ResolvedTool,
    source: Extract<ResolvedTool["source"], { kind: "connector" }>,
    input: unknown,
    ctx: ToolStepContext,
    resume?: ToolResume,
  ): Promise<ExecOutcome> {
    const { db, registry, breaker, credentials } = this.deps;
    const { orgId } = ctx;
    const connectorId = source.connectorId;
    const app = await db
      .selectFrom("connectors")
      .select(["name", "slug", "connector", "endpoint", "auth", "status"])
      .where("id", "=", connectorId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (app?.status !== "active") {
      return { kind: "error", message: `The app providing ${tool.key} is no longer available.` };
    }
    const found = await registry.findEnabledConnector(orgId, app.connector);
    if (!found) {
      return {
        kind: "error",
        message: `The connector for ${tool.key} is unavailable in this organization.`,
      };
    }
    const { connector } = found;
    const state = await breaker.check(orgId, connectorId);
    if (state.open) {
      return {
        kind: "error",
        message: breakerOpenMessage(app.name, state.failures, state.retryAfterSeconds),
      };
    }

    const auth = app.auth as ConnectorAuth;
    const personalUse = {
      operation: source.resources === true ? "resource" : "tool",
      connector,
      endpoint: app.endpoint,
    } as const;
    let injection: Promise<AuthInjection> | undefined;
    /** The credentials this call injected (including those read again after a 401), for redaction. */
    const injected: AuthInjection[] = [];
    // The kernel's credential layer saw the connector disabled during this call. Recorded here,
    // where the kernel reads credentials, so the outcome does not depend on the error a connector
    // lets through (it may wrap it, or an isolated connector's RPC may drop its class).
    let disabled: ConnectorDisabled | undefined;
    const noteDisabled = (e: unknown): never => {
      if (e instanceof ConnectorDisabled) disabled ??= e;
      throw e;
    };
    const getAuth = () => {
      injection ??= credentials
        .injection(orgId, connectorId, auth, ctx.accountId, personalUse)
        .then((inj) => {
          injected.push(inj);
          return inj;
        }, noteDisabled);
      return injection;
    };
    // 远端在调用途中向用户要输入（MCP elicitation，见 elicitation.ts）：需要问用户时中止本次调用、按 input_required
    // 处理；续跑时用 ctx.resume 的答案答复远端再次发起的同一请求。resources 工具不续跑，一律拒绝。
    const suspend = new AbortController();
    // an unattended run in `fail` mode declines every elicitation: no one is there to answer
    const unattended = unattendedFails(ctx.unattended);
    const elicit = new ElicitationSession({
      resume,
      onSuspend: () => suspend.abort(),
      declineAll: source.resources === true || unattended,
      ...(unattended && { declineNote: UNATTENDED_ELICITATION_NOTE }),
    });
    // 远端可能把收到的凭据回显在结果 / 错误 / elicitation 表单里：写入事件之前按本次注入的值打码（见 redact.ts）
    const clean = (o: ExecOutcome): ExecOutcome => {
      const redact = redactorFor(injected);
      if (o.kind === "result") {
        return { kind: "result", result: redactDeep(withNotes(o.result, elicit.notes), redact) };
      }
      if (o.kind === "error") {
        return { kind: "error", message: redact([o.message, ...elicit.notes].join(" ")) };
      }
      if (o.kind === "input_required") {
        return {
          kind: "input_required",
          form: redactDeep(o.form, redact) as InputForm,
          state: redactDeep(o.state, redact),
        };
      }
      return o;
    };
    /** 本次执行要问用户（elicitation）：服务可达，算成功；返回打码后的输入请求。 */
    const asked = async (): Promise<ExecOutcome | undefined> => {
      if (!elicit.pending) return undefined;
      await breaker.success(orgId, connectorId);
      return clean({
        kind: "input_required",
        form: elicit.pending.form,
        state: elicit.pending.state,
      });
    };
    const missing = (e: CredentialMissing): ExecOutcome =>
      e.ownership === "personal"
        ? {
            kind: "connection_required",
            connectorId,
            connectorName: app.name,
            connectorSlug: app.slug,
            ...(e.reconnect && { reconnect: true as const }),
            message: e.reconnect
              ? `The user needs to reconnect ${app.name}. A connect card was shown; ask the user to reconnect, then retry.`
              : personalMissingText(app.name),
          }
        : { kind: "error", message: ORG_MISSING_TEXT };
    // Read the credential once first: a missing one (or a needs_config connector) is settled before
    // any session opens, without relying on the connector to rethrow CredentialMissing.
    try {
      await getAuth();
    } catch (e) {
      if (e instanceof CredentialMissing) return missing(e);
      // an administrator disabled the connector after the status check: not a run failure
      if (disabled) return { kind: "error", message: disabled.message };
      // the authorization server is briefly unavailable for the token (OAuth): an actionable
      // message for the model instead of failing the whole turn
      if (e instanceof ToolError) return { kind: "error", message: e.message };
      throw e;
    }

    let opened: Promise<ConnectorSession> | undefined;
    let references: ConnectorReferenceAuth | undefined;
    try {
      // suspend 也参与竞速：为问用户中止时立即结束，不等连接器自己收尾
      const r = await this.bounded(
        ctx.signal,
        async (signal) => {
          references = this.connectorAuth(
            found.plugin,
            orgId,
            connector,
            app.endpoint,
            getAuth,
            // OAuth: force a refresh under the refresh lock (a refresh another replica made is used
            // as is), then drop this call's cached injection so the retry reads it again. A refused
            // refresh is CredentialMissing, rethrown by the connector and turned into "connection
            // required" below. Run once per call, after a 401 for one of its references.
            async () => {
              const stale = injected.at(-1);
              injection = undefined;
              await credentials
                .onUnauthorized(orgId, connectorId, auth, ctx.accountId, stale, personalUse)
                .catch(noteDisabled);
            },
            signal,
          );
          opened = connector.open({
            endpoint: app.endpoint,
            // a one-use reference per request; the credential stays in the kernel
            auth: references,
            onUnauthorized: references.onUnauthorized,
            signal,
            orgId,
            onElicit: elicit.handle,
            onToolsChanged: async () => {
              try {
                await this.deps.onToolsChanged(orgId, connectorId);
              } catch (err) {
                this.deps.log.warn("tools changed notification failed", {
                  orgId,
                  connectorId,
                  err,
                });
              }
            },
          });
          const session = await opened;
          await RunExecution.assertClaim();
          signal.throwIfAborted();
          // abort-any(short): roots are this call's linked signal (bounded) and its suspend
          // controller, both created for the call
          return source.resources
            ? runResourceTool(session, source.name, input)
            : // 交回已复核的定义（connector_tools.spec，含 connectorData）：连接器按它路由，远端变化须先经漂移复核
              session.callTool(source.name, input, AbortSignal.any([signal, suspend.signal]), {
                spec: tool.spec,
              });
        },
        suspend.signal,
      );
      if (r === "aborted") return { kind: "error", message: RUN_STOPPED_DURING_TEXT };
      const ask = await asked();
      if (ask) return ask;
      if (r === "timeout") {
        await breaker.failure(orgId, connectorId);
        return { kind: "error", message: timeoutText(tool.key, this.config.get().tools.timeoutMs) };
      }
      // 工具自己报告的错误（isError）说明服务可用，也算成功。
      await breaker.success(orgId, connectorId);
      return clean({ kind: "result", result: r.value });
    } catch (e) {
      // 为问用户而中止了调用：中止引起的错误不是失败
      const ask = await asked();
      if (ask) return ask;
      if (e instanceof CredentialMissing) return missing(e);
      // disabled during a refresh after a 401: the service did not fail, the breaker stays as is
      if (disabled) return clean({ kind: "error", message: disabled.message });
      // 熔断只计远端不可用（连接 / 传输错误、HTTP 5xx：连接器抛 kind = unavailable 的 ToolError 或原始错误）。
      // 其余 ToolError（JSON-RPC 业务错误、鉴权失败、重定向等）说明服务可达，与 isError 结果一样算成功。
      if (e instanceof ToolError && e.kind !== "unavailable")
        await breaker.success(orgId, connectorId);
      else await breaker.failure(orgId, connectorId);
      return clean(this.thrown(tool.key, e));
    } finally {
      if (opened) await this.closeSession(opened, tool.key);
      references?.end();
    }
  }

  /** 抛出的错误 → 给模型的结果：ToolError 的消息原样（插件约定为英文、可操作），其他只给错误类名。 */
  private thrown(key: string, e: unknown): ExecOutcome {
    if (e instanceof ToolError) return { kind: "error", message: e.message };
    // a ctx.deviceAccess refusal the handler let through: its message is actionable English
    if (e instanceof DeviceAccessError) return { kind: "error", message: e.message };
    // an extension tool's ctx.models.embed denied by a policy hook (spec B §5.4): the model sees the
    // deny text (sanitized reason), as for a denied tool call, not a generic failure
    if (
      e instanceof ApiError &&
      (e.code === "model.hook_denied" ||
        e.code === "model.budget_exceeded" ||
        e.code === "model.budget_currency_mismatch" ||
        e.code === "model.budget_unavailable")
    ) {
      return { kind: "error", message: e.message };
    }
    // the permission of the tool's registration was revoked mid-call (plan task 1.5c)
    if (e instanceof RegistrationWithdrawnError) {
      this.deps.log.warn("tool call aborted: registration withdrawn", {
        toolKey: key,
        plugin: e.plugin,
      });
      return { kind: "error", message: PLUGIN_WITHDRAWN_TOOL_ERROR };
    }
    // 提供工具的插件实例在调用进行中被撤销（停用 / 升级），排空时限到后中止（C17）
    if (e instanceof ExtensionUnloadedError) {
      this.deps.log.warn("tool call aborted: plugin unloaded", { toolKey: key, plugin: e.plugin });
      return { kind: "error", message: PLUGIN_UNLOADED_TOOL_ERROR };
    }
    // 不记参数与结果；错误经日志打码
    this.deps.log.warn("tool call failed", { toolKey: key, err: e });
    return { kind: "error", message: failedText(key, errName(e)) };
  }

  /**
   * 带超时与中止执行 work：合并 run 信号与超时信号传给 work，并与之竞速（work 不响应信号也按时返回）。
   * 返回 `{ value }`，或 `"timeout"` / `"aborted"`；work 自己的错误照常抛出。
   */
  private async bounded<T>(
    runSignal: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
    /** 额外参与竞速的信号（不传给 work）：中止时以 `Stopped` 抛出，由调用方判断原因。 */
    interrupt?: AbortSignal,
    /** 时限（毫秒），缺省 `tools.timeoutMs`。 */
    timeoutMs: number = this.config.get().tools.timeoutMs,
  ): Promise<{ value: T } | "timeout" | "aborted"> {
    if (runSignal.aborted) return "aborted";
    const deadline = performance.now() + timeoutMs;
    const timeout = new AbortController();
    // 本进程发起的调用自己的计时器，结束即清除
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    // The run outlives the call (2.7a-4 measured 20 runs of 1,000 tool calls: about 1 s of cleanup
    // after a major collection): linked signals, detached when the call ends.
    const call = linkSignals([runSignal, timeout.signal]);
    const signal = call.signal;
    toolCallDeadlines.set(signal, deadline);
    let onAbort: () => void = () => {};
    const raced = interrupt ? linkSignals([signal, interrupt]) : undefined;
    const race = raced?.signal ?? signal;
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Stopped());
      race.addEventListener("abort", onAbort, { once: true });
    });
    stopped.catch(() => {});
    try {
      const p = (async () => work(signal))();
      p.catch(() => {});
      return { value: await Promise.race([p, stopped]) };
    } catch (e) {
      if (signal.aborted) return runSignal.aborted ? "aborted" : "timeout";
      throw e;
    } finally {
      clearTimeout(timer);
      toolCallDeadlines.delete(signal);
      race.removeEventListener("abort", onAbort);
      raced?.dispose();
      call.dispose();
    }
  }

  /**
   * `ConnectorOpenArgs.auth` of one connector call: references bound to the connector's plugin,
   * the org and the call (`signal`), claimable until the call's deadline (at most a minute).
   */
  private connectorAuth(
    plugin: string,
    orgId: string,
    connector: Parameters<typeof connectorAuth>[0]["connector"],
    endpoint: unknown,
    injection: () => Promise<AuthInjection>,
    refresh: () => Promise<void>,
    signal: AbortSignal,
  ) {
    const references = this.deps.connectorReferences;
    return connectorAuth({
      references: references ?? {
        issue: () => {
          throw new ToolError("Connector credentials are unavailable on this server.");
        },
        revoke: () => {},
      },
      plugin,
      orgId,
      connector,
      endpoint,
      injection,
      refresh,
      log: this.deps.log,
      signal,
      ttlMs: Math.min(this.config.get().tools.timeoutMs, CONNECTOR_REFERENCE_MAX_TTL_MS),
    });
  }

  /** 关闭会话（打开仍在进行时等它完成后关闭），最多等 {@link CLOSE_WAIT_MS}；失败只记日志。 */
  private async closeSession(opened: Promise<ConnectorSession>, key: string): Promise<void> {
    const closing = opened
      .then((s) => s.close())
      .catch((err: unknown) =>
        this.deps.log.warn("connector session close failed", { toolKey: key, err }),
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      closing,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_WAIT_MS);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }

  /**
   * 工具结果里的显示摘要（`ToolResult.display`）：合法时只取 `{ summary: { zh, en } }`，没有给返回 undefined，
   * 不合法时记告警并丢弃（结果照常写入）。摘要只进事件日志给界面看，不进模型请求。
   */
  private displayOf(result: unknown, toolKey: string): ToolDisplay | undefined {
    const d = (result as { display?: unknown } | null)?.display;
    if (d === undefined) return undefined;
    const problems = validateToolDisplay(d);
    if (problems.length > 0) {
      this.deps.log.warn("tool returned an invalid display summary; dropped", {
        toolKey,
        problems,
      });
      return undefined;
    }
    const { zh, en } = (d as ToolDisplay).summary;
    return { summary: { zh, en } };
  }

  /**
   * A plugin tool's inline card (`ToolResult.card` → `tool_result.card`, display only): `view` must
   * be an `inline` ui contribution of the same extension and `key` at most 200 characters; anything
   * else is dropped with a warning and the result is written as usual. `placement` is kept when
   * `pinned` or `process` (an unknown value means `output`); `text` only with `pinned`, 1 to
   * {@link CARD_TEXT_MAX} characters; `badge` only with `pinned`, 1 to {@link CARD_BADGE_MAX}.
   */
  private cardOf(result: unknown, plugin: string, toolKey: string): ToolCard | undefined {
    const c = (result as { card?: unknown } | null)?.card;
    if (c === undefined) return undefined;
    const x = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
    const views = this.deps.inlineViews(plugin);
    const keyOk =
      x.key === undefined || (typeof x.key === "string" && x.key !== "" && x.key.length <= 200);
    if (typeof x.view !== "string" || !views?.has(x.view) || !keyOk) {
      this.deps.log.warn(
        "tool returned an inline card that is not an inline view of its extension; dropped",
        {
          toolKey,
          view: typeof x.view === "string" ? x.view.slice(0, 100) : undefined,
        },
      );
      return undefined;
    }
    // placement: an unknown value falls back to `output` (recorded as absent)
    let placement: "pinned" | "process" | undefined;
    if (x.placement === "pinned" || x.placement === "process") placement = x.placement;
    else if (x.placement !== undefined && x.placement !== "output") {
      this.deps.log.warn("tool returned an inline card with an unknown placement; using output", {
        toolKey,
        placement: typeof x.placement === "string" ? x.placement.slice(0, 50) : undefined,
      });
    }
    // text: only a pinned card carries it, at most CARD_TEXT_MAX characters
    let text: string | undefined;
    if (x.text !== undefined) {
      if (placement !== "pinned") {
        this.deps.log.warn(
          "tool returned inline card text without a pinned placement; text dropped",
          {
            toolKey,
          },
        );
      } else if (typeof x.text !== "string" || x.text === "" || x.text.length > CARD_TEXT_MAX) {
        this.deps.log.warn(
          "tool returned inline card text that is empty or too long; text dropped",
          {
            toolKey,
          },
        );
      } else text = x.text;
    }
    // badge: only a pinned card carries it, at most CARD_BADGE_MAX characters
    let badge: string | undefined;
    if (x.badge !== undefined) {
      if (placement !== "pinned") {
        this.deps.log.warn(
          "tool returned an inline card badge without a pinned placement; badge dropped",
          { toolKey },
        );
      } else if (typeof x.badge !== "string" || x.badge === "" || x.badge.length > CARD_BADGE_MAX) {
        this.deps.log.warn(
          "tool returned an inline card badge that is empty or too long; badge dropped",
          { toolKey },
        );
      } else badge = x.badge;
    }
    return {
      plugin,
      view: x.view,
      ...(x.key !== undefined && { key: x.key as string }),
      ...(placement !== undefined && { placement }),
      ...(text !== undefined && { text }),
      ...(badge !== undefined && { badge }),
    };
  }

  /**
   * A plugin tool's `InputRequired.open` (display only): `contribution` must be a
   * `conversation.panel` of the same extension and `item` at most 200 characters; anything else is
   * dropped with a warning and the form is asked as usual. The plugin is the tool's, never the
   * extension's word.
   */
  private openOf(
    open: unknown,
    plugin: string,
    toolKey: string,
  ): { plugin: string; contribution: string; item?: string } | undefined {
    const x = (typeof open === "object" && open !== null ? open : {}) as Record<string, unknown>;
    const itemOk =
      x.item === undefined || (typeof x.item === "string" && x.item !== "" && x.item.length <= 200);
    if (
      typeof x.contribution !== "string" ||
      !this.deps.panels(plugin).has(x.contribution) ||
      !itemOk
    ) {
      this.deps.log.warn(
        "tool asked for input with an open target that is not a panel of its extension; dropped",
        {
          toolKey,
          contribution:
            typeof x.contribution === "string" ? x.contribution.slice(0, 100) : undefined,
        },
      );
      return undefined;
    }
    return {
      plugin,
      contribution: x.contribution,
      ...(x.item !== undefined && { item: x.item as string }),
    };
  }

  /**
   * A builtin's structured view (`tool_result.view`, display only): checked against
   * {@link ToolViewSchema}; an invalid one is dropped with a warning and the result is written as usual.
   */
  private viewOf(result: unknown, toolKey: string): ToolView | undefined {
    const v = (result as { view?: unknown } | null)?.view;
    if (v === undefined) return undefined;
    const parsed = ToolViewSchema.safeParse(v);
    if (!parsed.success) {
      this.deps.log.warn("builtin tool returned an invalid view; dropped", { toolKey });
      return undefined;
    }
    return parsed.data;
  }

  /**
   * 管线第 6 阶段：写 `tool_result`（与 `connection_required` 同批）。传入 `callAudit`（即工具实际执行过；
   * 耗时 null = 执行过但耗时未知，如续跑时「有开始无结果」的调用）时在同一事务里写审计 `tool.called`。
   * 审计链（R6）：actor = 发起人 → agent（id + 版本）→ 会话 / 运行 / 调用 / 工具（连接器工具带 connectorId）→
   * 放行依据（审批人 / 授权 / 策略）。不含参数、结果与凭据。
   */
  private async writeResult(
    ctx: ToolStepContext,
    callId: string,
    toolKey: string,
    r: {
      content: string;
      isError: boolean;
      outputId?: string;
      recovery?: "uncertain";
      contentTypes?: string[];
      loadedTools?: string[];
      media?: ToolResultMedia[];
      display?: ToolDisplay;
      view?: ToolView;
      card?: ToolCard;
      review?: ReviewRecord;
    },
    pre: AppendEvent[] = [],
    callAudit?: CallAudit,
    /** Extra audit entries written in the same transaction (e.g. `hook.denied`). */
    audits: AuditEntry[] = [],
  ): Promise<void> {
    const events: AppendEvent[] = [
      ...pre,
      {
        type: "tool_result",
        runId: ctx.runId,
        idemKey: idem.result(ctx.runId, callId),
        payload: { step: ctx.step, callId, toolKey, ...r },
      },
    ];
    if (callAudit === undefined && audits.length === 0) {
      await this.deps.eventLog.append(ctx.conversationId, events);
      return;
    }
    const written = await this.writeResultIn(ctx, callId, toolKey, r, events, callAudit, audits);
    await this.deps.eventLog.notify(ctx.conversationId, Math.max(...written.map((e) => e.seq)));
  }

  /** The result's events and audit rows in one transaction (see {@link writeResult}). */
  @Transactional()
  private async writeResultIn(
    ctx: ToolStepContext,
    callId: string,
    toolKey: string,
    r: { isError: boolean },
    events: AppendEvent[],
    callAudit: CallAudit | undefined,
    audits: AuditEntry[],
  ) {
    const t = this.deps.db;
    const out = await this.deps.eventLog.appendIn(ctx.conversationId, events);
    for (const a of audits) await audit(t, a);
    if (callAudit === undefined) return out;
    await audit(t, {
      actorAccountId: ctx.accountId,
      orgId: ctx.orgId,
      action: "tool.called",
      target: ctx.conversationId,
      detail: {
        toolKey,
        isError: r.isError,
        durationMs: callAudit.durationMs,
        agentId: ctx.agentId,
        agentVersion: ctx.agentVersion,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        callId,
        ...(callAudit.connectorId !== null && { connectorId: callAudit.connectorId }),
        ...callAudit.authorization,
      },
    });
    for (const a of callAudit.audits ?? []) await audit(t, a);
    return out;
  }
}

/**
 * This module's request-borne owner authority: a run's tool call or review, under the run's live execution claim. Its calls are pinned by
 * `device-call-authority-callers.test.ts`; a job never calls it (jobs pass `WORKER_AUTHORITY`).
 */
function toolCallAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}
