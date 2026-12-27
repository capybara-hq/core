import type { Logger, SiteAccessApproval } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { appendMissingGrant, reviewHoldKey } from "../automations/unattended.js";
import { ConversationApprovalProfile } from "../conversations/approval-profile.js";
import { AttachmentsService } from "../conversations/attachments.service.js";
import { type AppendEvent, EventLog } from "../conversations/event-log.js";
import type { EventPayload, ReviewRecord } from "../conversations/events.js";
import { DeviceSiteGrants } from "../device-access/site-grants.js";
import { ConversationDevices } from "../devices/conversation-devices.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { ExtensionHost } from "../extensions/host.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { ReplicaStatusStore } from "../extensions/sources.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { UNKNOWN_RESULT_TEXT } from "../runtime/context/pairing.js";
import type { AuditEntry } from "../runtime/hook-calls.js";
import type { WaitingFor } from "../runtime/loop.js";
import type { DispatchArgs } from "../runtime/subagents/dispatch.js";
import { SubagentMessages } from "../runtime/subagents/messages.js";
import { pairStoppedForks } from "../runtime/subagents/skill-fork.js";
import { SubagentsService } from "../runtime/subagents/subagents.service.js";
import { accountAuthority } from "../sandbox/device-call-authority.js";
import { type LoopbackGrantKey, LoopbackGrants } from "../sandbox/loopback-grants.js";
import { NetworkGrants, type NetworkRunState } from "../sandbox/network-grants.js";
import { SandboxOperationAuthority } from "../sandbox/operation-authority.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionAutoGrants } from "../sandbox/permission-auto-grants.js";
import { PermissionCallGrants } from "../sandbox/permission-call-grants.js";
import type { PermissionCandidate } from "../sandbox/permission-call-types.js";
import { PermissionFacts } from "../sandbox/permission-facts.js";
import type { CommandReview } from "../sandbox/review/index.js";
import { CommandReviewService } from "../sandbox/review/review.service.js";
import { SandboxService } from "../sandbox/sandbox.service.js";
import { ApprovalsService, type NetworkAskDetail } from "./approvals.service.js";
import { Breaker } from "./breaker.js";
import { ConnectorReferences } from "./connector-references.js";
import { Credentials } from "./credentials.js";
import { ToolDrift } from "./drift.js";
import type { DenialHint, ReportedHost } from "./network-asks.js";
import { OrgToolSwitches } from "./org-tool-switches.js";
import { ToolOutputs } from "./outputs.js";
import { executeConnectorTool } from "./pipeline/execute-connector.js";
import { executeLocalTool } from "./pipeline/execute-local.js";
import { idem, MANAGED_OPERATION_TOOLS } from "./pipeline/helpers.js";
import type { ReviewKind } from "./pipeline/messages.js";
import { handleNetworkBlocked } from "./pipeline/network-blocked.js";
import { runPipelineStep } from "./pipeline/process-call.js";
import { recoverBash } from "./pipeline/recovery.js";
import { runPipelineCall } from "./pipeline/run-call.js";
import {
  type AskDecidedEvent,
  type CallAudit,
  type CallRerunOptions,
  type DecidePolicy,
  type ExecOutcome,
  type NetworkBlockedOutcome,
  type PipelineDeps,
  type PipelineRuntime,
  type Resolved,
  type ReviewedRoots,
  TOOL_PIPELINE_HOOKS,
  type ToolCall,
  type ToolPipelineHooks,
  type ToolResume,
  type ToolStepContext,
  type ToolStepOutcome,
} from "./pipeline/types.js";
import { createDecidePolicy } from "./policy.js";
import { type QuestionCarried, QuestionsService } from "./questions.service.js";
import { type BuiltinCallContext, type ResolvedTool, ToolRegistry } from "./registry.js";
import { ToolAskReview, type ToolAskReviewer } from "./tool-review.js";

// Re-export every public symbol from the pipeline modules to preserve the external API 1:1.
export {
  extensionCallContext,
  extensionCallGate,
  toolIdempotencyKey,
} from "./pipeline/helpers.js";
export {
  APPROVAL_CANCELLED_TEXT,
  APPROVAL_DENIED_TEXT,
  approvalDeniedText,
  approvalExpiredText,
  commandDeclinedText,
  commandDeniedText,
  commandTooLongReason,
  commandTooLongText,
  commandUnattendedText,
  deviceStartingTimeoutText,
  hookDeniedText,
  INPUT_CANCELLED_TEXT,
  INPUT_SKIPPED_TEXT,
  leakedOnCardText,
  PERMISSION_SUPPORT_UNVERIFIED_TEXT,
  PERSON_DECIDES_UNATTENDED_TEXT,
  PERSON_FIELDS_ROLE_TEXT,
  PERSON_FIELDS_UNATTENDED_TEXT,
  PERSON_ONLY_ROLE_TEXT,
  PERSON_ONLY_UNATTENDED_TEXT,
  permissionCheckFailedText,
  QUESTION_SKIPPED_TEXT,
  type ReviewKind,
  RUN_STOPPED_DURING_TEXT,
  RUN_STOPPED_TEXT,
  secureInputCancelledText,
  secureInputExpiredText,
  TOO_MANY_INPUT_REQUESTS_TEXT,
  TOO_MANY_WATCHED_WAITS_TEXT,
  TOOL_AUTO_REASON,
  toolReviewDeniedText,
  WAIT_SKIPPED_TEXT,
  watchWithoutWatcherText,
  withLeakedOnCard,
} from "./pipeline/messages.js";
export { keptExtras } from "./pipeline/presentation.js";
export {
  type ApprovalPolicySource,
  type AskRequest,
  type DecidePolicy,
  type ExecOutcome,
  type ExtensionCallGate,
  type PolicyContext,
  type PolicyDecision,
  type ServiceBlocked,
  type SubagentDispatch,
  TOOL_PIPELINE_HOOKS,
  type ToolPipelineHooks,
  type ToolResume,
  type ToolStepContext,
  type ToolStepOutcome,
} from "./pipeline/types.js";

/**
 * Tool execution pipeline (spec 5.4 / 6.2): each stage is a focused module —
 * `resolveOutputRefs` -> `validateInput` -> `decidePolicy` / approval / review -> `execute`
 * (timeout, abort, circuit breaker) -> `renderResult` / `spillIfLarge` -> write `tool_result`
 * and audit rows.
 *
 * Side effects are never blindly retried (spec 4.3): `tool_call_started` is written before
 * execution; on resume, any started call without a result records unknown/recovered outcome.
 */
@Injectable()
export class ToolPipeline {
  private readonly decide: DecidePolicy;
  private readonly deps: PipelineDeps;
  private readonly runtime: PipelineRuntime;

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
      // Builtins entering a device on the managed operation route (`inToolSandbox` /
      // `inSandboxPreparation`): their review is the permission review whose approvals issue the
      // exact call grants admission reads.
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
    // The default policy reads live, on the context's handle.
    this.decide = decide ?? ((tool, def, c) => createDecidePolicy(kdb.db)(tool, def, c));
    this.runtime = this.createRuntime();
  }

  private createRuntime(): PipelineRuntime {
    return {
      deps: this.deps,
      config: this.config,
      decide: (tool, def, c) => this.decide(tool, def, c),
      permissionAuthority: this.permissionAuthority,
      permissionGrants: this.permissionGrants,
      autoGrants: this.autoGrants,
      permissionLocks: this.permissionLocks,
      sandboxes: this.sandboxes,
      approvalProfile: this.approvalProfile,
      toolReview: this.toolReview,
      resultImages: this.resultImages,
      loopbackGrants: this.loopbackGrants,
      permissionFacts: this.permissionFacts,
      siteGrants: this.siteGrants,
      extensions: this.extensions,
      replicas: this.replicas,
      // Keep the four `toolCallAuthority` call sites pinned directly in `tools/pipeline.ts`.
      permissionReviewAuthority: (ctx) => toolCallAuthority(ctx),
      gitRootsAuthority: (ctx) => toolCallAuthority(ctx),
      loopbackAuthority: (ctx) => toolCallAuthority(ctx),
      siteAccessAuthority: (ctx) => toolCallAuthority(ctx),
      recordMissingGrant: (taskRunId, key) => this.recordMissingGrant(taskRunId, key),
      recordAskDecisionIn: (ctx, idemKey, payload) =>
        this.recordAskDecisionIn(ctx, idemKey, payload),
      recordReviewHold: (taskRunId, kind) => this.recordReviewHold(taskRunId, kind),
      findPermissionGrant: (candidate) => this.findPermissionGrant(candidate),
      recordPermissionReview: (candidate, verdict, task) =>
        this.recordPermissionReview(candidate, verdict, task),
      grantLoopbackIn: (...args) => this.grantLoopbackIn(...args),
      recordLoopbackReview: (ctx, event) => this.recordLoopbackReview(ctx, event),
      writeResultIn: (...args) => this.writeResultIn(...args),
      // Dispatch through `this.*` dynamically so test spies (`vi.spyOn(pipeline, ...)`) intercept.
      runCall: (...args) => this.runCall(...args),
      execute: (...args) => this.execute(...args),
      networkBlocked: (...args) => this.networkBlocked(...args),
    };
  }

  /**
   * Tools node: sequentially processes every `tool_call` in this step's assistant message, ending
   * each call with a `tool_result` (preserving the invariant that no request is built while a
   * recorded call lacks a result). Already-resolved calls are skipped; started calls without a
   * result record unknown/recovered outcome; stopped runs do not execute. If a call requires user
   * approval or input, returns `suspended` and leaves remaining calls for resume.
   */
  async runStep(given: ToolStepContext): Promise<ToolStepOutcome> {
    return runPipelineStep(this.runtime, given);
  }

  /**
   * Writes, in the caller's transaction (`mandatory`), what a run that is being stopped still
   * owes its log: the report of its fork invocation (`pairStoppedForks`).
   */
  @Transactional({ propagation: "mandatory" })
  async stopOpenAgentCalls(
    runId: string,
  ): Promise<{ steps: number[]; callIds: Set<string>; toSeq: number | null; fire: () => void }> {
    const forks = await pairStoppedForks(this.deps.db, this.deps.eventLog, runId);
    return { steps: [], callIds: new Set(forks.callIds), toSeq: forks.toSeq, fire: () => {} };
  }

  /**
   * The caller holds the terminal run and conversation locks. The terminal append notifies
   * readers for this result too, and shares its idempotency key with ordinary resumption.
   */
  @Transactional({ propagation: "mandatory" })
  async recoverBashIn(
    ctx: Pick<ToolStepContext, "orgId" | "accountId" | "conversationId" | "runId" | "step">,
    call: Pick<ToolCall, "id" | "input">,
  ): Promise<void> {
    const idemKey = idem.result(ctx.runId, call.id);
    if (await this.deps.eventLog.findByIdem(ctx.conversationId, idemKey)) return;
    const result = (await recoverBash(this.runtime, ctx, call)) ?? {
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

  /**
   * Pipeline stage 4: execution. Builtin and extension tools invoke their handlers directly;
   * connector tools open and close a session per call. Enforces `tools.timeoutMs` and run abort
   * signal; circuit breaker applies to connector tools only (keyed by org x connector).
   */
  async execute(
    tool: ResolvedTool,
    input: unknown,
    ctx: ToolStepContext,
    callId: string,
    resume?: ToolResume,
    stepTools?: readonly ResolvedTool[],
    reviewed?: ReviewedRoots,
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
    if (tool.source.kind === "connector") {
      return executeConnectorTool(this.runtime, tool, tool.source, input, ctx, resume);
    }
    return executeLocalTool(
      this.runtime,
      tool,
      input,
      ctx,
      callId,
      resume,
      stepTools,
      reviewed,
      approvalEvidence,
      decision,
      secureInputId,
      siteAccess,
      silentGeneration,
      callAttempt,
    );
  }

  // Preserved as a private facade method because `loopback-asks-service.test.ts` spies on it.
  private async runCall(
    ctx: ToolStepContext,
    call: ToolCall,
    resolved: Resolved,
    attempt: number,
    resume: ToolResume | undefined,
    carried: QuestionCarried = {},
    rerun: CallRerunOptions = {},
  ): Promise<WaitingFor | undefined> {
    return runPipelineCall(this.runtime, ctx, call, resolved, attempt, resume, carried, rerun);
  }

  // Preserved as a private facade method because `network-asks-service.test.ts` spies on it.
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
      denialHint?: DenialHint;
    },
    escalation?: "available" | "escalated",
    escalationRefusal?: string,
    service?: { name: string; attempt: number; url: string | null },
    planOnly?: true,
  ): Promise<NetworkBlockedOutcome> {
    return handleNetworkBlocked(
      this.runtime,
      ctx,
      callId,
      toolKey,
      input,
      report,
      pre,
      callAudit,
      result,
      escalation,
      escalationRefusal,
      service,
      planOnly,
    );
  }

  // ---- Transactional boundaries owned by the facade (`this.txHost`) ----

  @Transactional()
  private async recordMissingGrant(taskRunId: string, key: string): Promise<void> {
    await appendMissingGrant(this.deps.db, taskRunId, key);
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

  @Transactional()
  private async recordReviewHold(taskRunId: string, kind: ReviewKind): Promise<void> {
    await appendMissingGrant(this.deps.db, taskRunId, reviewHoldKey(kind));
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
    let decisionSource: "task-grant" | "review-model" | "rule";
    if (task) decisionSource = "task-grant";
    else if (verdict.by === "classifier") decisionSource = "review-model";
    else decisionSource = "rule";
    const events = await this.deps.eventLog.appendIn(candidate.binding.conversationId, [
      {
        type: "permission_reviewed",
        runId: candidate.binding.runId,
        payload: {
          ...candidate,
          outcome: verdict.decision,
          reason: verdict.reason,
          // A task grant supplies the crossing. Sensitive consents still require review.
          decisionSource,
        },
      },
    ]);
    const event = events[0];
    if (!event) throw new Error("The review event was not recorded");
    if (verdict.decision === "allow" && (task || verdict.by === "classifier")) {
      await this.permissionGrants.issueLocked(candidate, {
        source: task ? "task-grant" : "review-model",
        reviewEventSeq: event.seq,
        decidedBy: null,
      });
    }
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

  /** The result's events and audit rows in one transaction. */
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
 * This module's request-borne owner authority: a run's tool call or review, under the run's live
 * execution claim. Its calls are pinned by `device-call-authority-callers.test.ts`; a job never
 * calls it (jobs pass `WORKER_AUTHORITY`).
 */
function toolCallAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}
