import type {
  ConversationSource,
  FormAnswer,
  InputForm,
  Logger,
  ServiceBlockedHost,
  SiteAccessApproval,
  ToolDisplay,
} from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../../agents/definition.js";
import type { UnattendedRun } from "../../automations/unattended.js";
import type { OutsideSandboxExec } from "../../background/launch.js";
import type { ConversationApprovalProfile } from "../../conversations/approval-profile.js";
import type { AttachmentsService } from "../../conversations/attachments.service.js";
import type { AppendEvent, EventLog } from "../../conversations/event-log.js";
import type {
  ConversationEvent,
  EventPayload,
  ReviewRecord,
  ToolView,
} from "../../conversations/events.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { ReportedSiteAccess } from "../../device-access/site-access-request.js";
import type { DeviceSiteGrants } from "../../device-access/site-grants.js";
import type { ConversationDevices } from "../../devices/conversation-devices.js";
import type { EffectiveConfigs } from "../../extensions/effective-config.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { ReplicaStatusStore } from "../../extensions/sources.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { AuditEntry, ConversationKindForHooks, HookRunner } from "../../runtime/hook-calls.js";
import type { SubagentParent, WaitingFor } from "../../runtime/loop.js";
import type { DispatchArgs, DispatchOutcome } from "../../runtime/subagents/dispatch.js";
import type { SubagentMessages } from "../../runtime/subagents/messages.js";
import type { DeviceCallAuthority } from "../../sandbox/device-call-authority.js";
import type { LoopbackGrantKey, LoopbackGrants } from "../../sandbox/loopback-grants.js";
import type { NetworkRunState } from "../../sandbox/network-grants.js";
import type { SandboxOperationAuthority } from "../../sandbox/operation-authority.js";
import type { PermissionAuthorityLock } from "../../sandbox/permission-authority-lock.js";
import type { PermissionAutoGrants } from "../../sandbox/permission-auto-grants.js";
import type { PermissionCallGrants } from "../../sandbox/permission-call-grants.js";
import type {
  PermissionCallBinding,
  PermissionCandidate,
} from "../../sandbox/permission-call-types.js";
import type { PermissionFacts } from "../../sandbox/permission-facts.js";
import type { CommandReview } from "../../sandbox/review/index.js";
import type { SandboxService } from "../../sandbox/sandbox.service.js";
import type {
  ApprovalRecord,
  ApprovalScope,
  ApprovalsService,
  KeptToolResult,
  NetworkAskDetail,
} from "../approvals.service.js";
import type { Breaker } from "../breaker.js";
import type { ConnectorReferences } from "../connector-references.js";
import type { Credentials } from "../credentials.js";
import type { DenialHint, NetworkPlan, ReportedHost } from "../network-asks.js";
import type { OrgToolPolicyRevision as OrgAskRevision } from "../org-tool-policies.js";
import type { OrgToolSwitches } from "../org-tool-switches.js";
import type { ToolOutputs } from "../outputs.js";
import type { GrantKind } from "../policy.js";
import type { QuestionCarried, QuestionsService } from "../questions.service.js";
import type {
  AgentTools,
  BuiltinCallContext,
  CallPolicy,
  ResolvedTool,
  ToolRegistry,
  ToolResultMedia,
} from "../registry.js";
import type { ToolAskReviewer } from "../tool-review.js";
import type { ReviewKind } from "./messages.js";

// ---- Policy types (evaluation in policy.ts) ----

/** Approval request requiring human decision (used by `ApprovalsService.request`). */
export interface AskRequest {
  toolKey: string;
  /** Fingerprint of the approved tool definition (used to match session/forever grants). */
  specHash: string;
  /** Source connector for connector tools; null for extension/builtin tools. */
  connectorId: string | null;
  /** Designated approver (the requester); null under role escalation. */
  requestedFor: string | null;
  /** Required role under role escalation (R1); otherwise null. */
  approverRole: OrgRole | null;
  /** Which rule asked (display only, written to `approval_requested.policy`). */
  policy: ApprovalPolicySource;
  /** Organization policy rows that require a once-only human approval, regardless of source. */
  orgAskRevisions?: readonly OrgAskRevision[];
}

export class OrgToolPolicyChanged extends Error {}
export class OrgToolDenied extends Error {}
export class Stopped extends Error {}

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
 * Policy decision for a tool call. `unavailable` means the tool became unavailable at execution
 * time (connector/tool missing, disabled, deleted, or pending review), carrying the factual reason
 * so the pipeline writes an unavailable explanation instead of a policy denial.
 */
export type PolicyDecision =
  | "allow"
  | "deny"
  | { ask: AskRequest }
  | { unavailable: string }
  /** A remembered grant allows an `ask` call (executed as allow; audit records the grant kind). */
  | { grant: GrantKind }
  /**
   * Refused without an approval: an unattended run in `fail` mode (scheduled tasks spec §7). The
   * text is the tool error; `missingGrant` is added to the task run's `missing_grants`.
   */
  | { refused: string; missingGrant?: string };

export interface PolicyContext {
  orgId: string;
  /** Account that triggered the run. */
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

/** Pipeline stage 3: policy decision. */
export type DecidePolicy = (
  tool: ResolvedTool,
  agentDef: AgentDefinition,
  ctx: PolicyContext,
) => Promise<PolicyDecision>;

// ---- Pipeline types ----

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

/** Optional provider: the pipeline's {@link ToolPipelineHooks} (tests). */
export const TOOL_PIPELINE_HOOKS = Symbol("TOOL_PIPELINE_HOOKS");

/** `tool_result.card`: an inline card under the call (display only). */
export type ToolCard = {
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

/** What the pipeline calls through (the sub-agent dispatch is read at call time). */
export interface PipelineDeps {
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
  /** Creates and reads approvals for tool calls and refused network hosts. */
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
  /** Creates and reads user input requests when a handler returns `input_required`. */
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

/** Context required by the tools node to process one step of tool calls. */
export interface ToolStepContext {
  orgId: string;
  conversationId: string;
  runId: string;
  step: number;
  agentId: string;
  /** Agent version used by this run (recorded in the audit chain). */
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
  /** Run abort signal (user stop / deadline). */
  signal: AbortSignal;
  /** Run deadline (epoch ms), passed to builtins to tighten command timeouts (Ruling M20). */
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

/** Result of one tools step: either all calls have results, or one call suspended waiting on input/approval. */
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

/** Result of the tool execution stage. */
export type ExecOutcome =
  /** The tool returned a result (possibly reporting `isError` or malformed; handled by rendering). */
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
  /** Execution failed (timeout, thrown error, breaker open, abort, etc.); message is model-visible. */
  | {
      kind: "error";
      message: string;
      blocked?: ServiceBlocked;
      review?: ReviewRecord;
      siteAccess?: ReportedSiteAccess;
    }
  /** Trigger account lacks a personal credential; writes `connection_required` alongside the error. */
  | {
      kind: "connection_required";
      connectorId: string;
      connectorName: string;
      connectorSlug: string;
      message: string;
      reconnect?: true;
    };

export type ToolCall = { id: string; name: string; input: unknown };
export type Resolved = AgentTools;

/** What the review stage found for one call (auto mode spec §5.4). */
export type ReviewOutcome =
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
 * Audit chain authorization basis (spec 3.6 R6): executed under an approval (id, approver, scope),
 * a remembered grant, an allow policy, or an automatic profile decision. On resume, a started call
 * without a result omits authorization if no matching approved record exists.
 */
export type Authorization =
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
export type AskDecisionSource = "review-model" | "full-access";

/** What the profile step found for one ask (R1-R3). */
export type ProfileStepOutcome =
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

/** A recorded `tool_ask_decided` event. */
export type AskDecidedEvent = Extract<ConversationEvent, { type: "tool_ask_decided" }>;

/** Additional audit metadata for `tool.called` (passed whenever the tool actually executed). */
export interface CallAudit {
  durationMs: number | null;
  connectorId: string | null;
  authorization?: Authorization;
  /** More audit rows of the call, written once with its `tool.called`. */
  audits?: AuditEntry[];
}

/** What {@link extensionCallGate} decided. */
export type ExtensionCallGate =
  | { ok: true; config: unknown }
  /**
   * Refused: `message` is the model's text; `transient` when the extension is only not loaded on
   * this replica (a rolling upgrade, reconcile lag), not refused in the org.
   */
  | { ok: false; message: string; transient: boolean };

export interface SiteRerun {
  attempt: number;
  toolSpecHash: string;
  callInputHash: string;
  deviceId: string;
  approval: SiteAccessApproval;
  binding?: PermissionCallBinding;
}

export type CallRerunOptions = {
  notes?: readonly string[];
  loopbackRerun?: boolean;
  site?: SiteRerun;
};

export type ReviewedRoots = {
  reviewSkillDevice?: BuiltinCallContext["reviewSkillDevice"];
  workingRoot?: string | undefined;
  against?: string | undefined;
  escalation?: "available" | "escalated" | undefined;
  escalationRefusal?: string | undefined;
  outsideExec?: OutsideSandboxExec;
  projectWriteRefusal?: BuiltinCallContext["projectWriteRefusal"];
};

export type NetworkBlockedOutcome =
  | { kind: "wait"; wait: WaitingFor; content: string }
  | {
      kind: "write";
      event: AppendEvent | null;
      notes: string[];
      addressNote?: NetworkPlan["addressNote"];
    };

export type ToolResultWriteInput = {
  deviceRefusal?: { reason: "device_policy_none"; action: "start_new_chat_with_device" };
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
};

/**
 * Shared runtime surface provided by the `ToolPipeline` facade to its submodules. Keeps all NestJS
 * DI wiring, `@Transactional()` boundaries, authority minting, and test-spied methods on the facade
 * while avoiding any circular import of `../pipeline.js`.
 */
export interface PipelineRuntime {
  readonly deps: PipelineDeps;
  readonly config: Pick<KernelConfigService, "get">;
  readonly decide: DecidePolicy;
  readonly permissionAuthority?: SandboxOperationAuthority | undefined;
  readonly permissionGrants?: PermissionCallGrants | undefined;
  readonly autoGrants?: PermissionAutoGrants | undefined;
  readonly permissionLocks?: PermissionAuthorityLock | undefined;
  readonly sandboxes?:
    | (Pick<SandboxService, "ensureRunning" | "hostRefusal" | "nearestGitRoots"> &
        Partial<Pick<SandboxService, "recoverCommand">>)
    | undefined;
  readonly approvalProfile?:
    | (Pick<ConversationApprovalProfile, "resolve"> &
        Partial<Pick<ConversationApprovalProfile, "canAdmitRecorded">>)
    | undefined;
  readonly toolReview?: ToolAskReviewer | undefined;
  readonly resultImages?: Pick<AttachmentsService, "storeRead"> | undefined;
  readonly loopbackGrants?: Pick<LoopbackGrants, "grantIn" | "forCall" | "liveForRoot"> | undefined;
  readonly permissionFacts?: Pick<PermissionFacts, "deviceSandboxFacts"> | undefined;
  readonly siteGrants?: DeviceSiteGrants | undefined;
  readonly extensions?: Pick<ExtensionRegistry, "current"> | undefined;
  readonly replicas?: Pick<ReplicaStatusStore, "isolationRefusesKey"> | undefined;
  // Authority minters (keep all `toolCallAuthority` call sites pinned in `tools/pipeline.ts`).
  permissionReviewAuthority(ctx: ToolStepContext): DeviceCallAuthority;
  gitRootsAuthority(ctx: ToolStepContext): DeviceCallAuthority;
  loopbackAuthority(ctx: ToolStepContext): DeviceCallAuthority;
  siteAccessAuthority(ctx: ToolStepContext): DeviceCallAuthority;
  // Transactional operations owned by the facade's `@Transactional()` methods.
  recordMissingGrant(taskRunId: string, key: string): Promise<void>;
  recordAskDecisionIn(
    ctx: ToolStepContext,
    idemKey: string,
    payload: EventPayload<"tool_ask_decided">,
  ): Promise<{ event: AskDecidedEvent; fresh: boolean }>;
  recordReviewHold(taskRunId: string, kind: ReviewKind): Promise<void>;
  findPermissionGrant(
    candidate: PermissionCandidate,
  ): ReturnType<PermissionCallGrants["findForAdmission"]>;
  recordPermissionReview(
    candidate: PermissionCandidate,
    verdict: { decision: "allow" | "ask" | "deny"; by: "rule" | "classifier"; reason: string },
    task?: boolean,
  ): Promise<void>;
  grantLoopbackIn(
    ctx: ToolStepContext,
    callId: string,
    toolKey: string,
    r: { isError: boolean },
    key: LoopbackGrantKey,
    call: { runId: string; callId: string; attempt: number },
    source: "full-access" | "review-model",
    events: AppendEvent[],
    callAudit: CallAudit,
  ): Promise<void>;
  recordLoopbackReview(ctx: ToolStepContext, event: AppendEvent): Promise<void>;
  writeResultIn(
    ctx: ToolStepContext,
    callId: string,
    toolKey: string,
    r: { isError: boolean },
    events: AppendEvent[],
    callAudit: CallAudit | undefined,
    audits: AuditEntry[],
  ): Promise<ConversationEvent[]>;
  // Facade methods that tests spy on via `vi.spyOn(pipeline, ...)`.
  runCall(
    ctx: ToolStepContext,
    call: ToolCall,
    resolved: Resolved,
    attempt: number,
    resume: ToolResume | undefined,
    carried?: QuestionCarried,
    rerun?: CallRerunOptions,
  ): Promise<WaitingFor | undefined>;
  execute(
    tool: ResolvedTool,
    input: unknown,
    ctx: ToolStepContext,
    callId: string,
    resume?: ToolResume,
    stepTools?: readonly ResolvedTool[],
    reviewed?: ReviewedRoots,
    approvalEvidence?: Pick<BuiltinCallContext, "approvalId" | "personallyConfirmed">,
    decision?: BuiltinCallContext["decision"],
    secureInputId?: string,
    siteAccess?: SiteAccessApproval,
    silentGeneration?: number,
    callAttempt?: number,
  ): Promise<ExecOutcome>;
  networkBlocked(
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
      denialHint?: DenialHint;
    },
    escalation?: "available" | "escalated",
    escalationRefusal?: string,
    service?: { name: string; attempt: number; url: string | null },
    planOnly?: true,
  ): Promise<NetworkBlockedOutcome>;
}

export type KeptToolResultWithText = KeptToolResult & { text: string };
