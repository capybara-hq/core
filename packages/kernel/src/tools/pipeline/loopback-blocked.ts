import { DeviceAccessError, type NetworkBlockLayer } from "@capybara-hq/plugin-sdk";
import type { AppendEvent } from "../../conversations/event-log.js";
import { withTransactionFencePrelude } from "../../infra/database/transaction-host.js";
import type { WaitingFor } from "../../runtime/loop.js";
import {
  type LoopbackGrantKey,
  type LoopbackGrantRow,
  LoopbackLimitError,
  loopbackRefusal,
} from "../../sandbox/loopback-grants.js";
import type { SandboxOperationAuthority } from "../../sandbox/operation-authority.js";
import { permissionScopeHash } from "../../sandbox/permission-facts.js";
import { approverForCrossing } from "../../sandbox/review/permission-candidate.js";
import { LOOPBACK_FULL_ACCESS_REASON } from "../../sandbox/review/review.service.js";
import type { KeptToolResult } from "../approvals.service.js";
import {
  loopbackGrantedNote,
  loopbackNotAppliedNote,
  loopbackPendingNote,
  loopbackReviewDeniedNote,
  planLoopbackAsk,
} from "../loopback-asks.js";
import {
  clipKept,
  type DenialHint,
  MAX_NETWORK_ASKS_PER_RUN,
  otherAskPendingNote,
  serviceAskedNote,
  tooManyNote,
  withNetworkNotes,
} from "../network-asks.js";
import type { ResolvedTool } from "../registry.js";
import { approvalWait, loopbackReadyRerunIdemKey, reviewParentOf } from "./helpers.js";
import { keptContent } from "./presentation.js";
import type {
  CallAudit,
  KeptToolResultWithText,
  PipelineRuntime,
  ToolCall,
  ToolStepContext,
} from "./types.js";

type LoopbackRuntime = Pick<
  PipelineRuntime,
  | "deps"
  | "config"
  | "loopbackGrants"
  | "permissionFacts"
  | "permissionAuthority"
  | "permissionLocks"
  | "loopbackAuthority"
  | "grantLoopbackIn"
  | "recordLoopbackReview"
  | "writeResultIn"
  | "networkBlocked"
>;

export type LoopbackBlockedOutcome =
  | { kind: "none" }
  | { kind: "wait"; wait: WaitingFor; content: string }
  | { kind: "rerun"; notes: string[] }
  | { kind: "write"; notes: string[] };

/** The call's live loopback port grant (null: none, ended, or no grants service). */
export async function loopbackGrantOf(
  runtime: Pick<PipelineRuntime, "loopbackGrants">,
  runId: string,
  callId: string,
): Promise<LoopbackGrantRow | null> {
  return (await runtime.loopbackGrants?.forCall(runId, callId)) ?? null;
}

/**
 * The attempt that recorded a ready-grant loopback rerun for this call, or null when none did.
 */
export async function readyLoopbackRerunOf(
  runtime: Pick<PipelineRuntime, "deps">,
  conversationId: string,
  runId: string,
  callId: string,
): Promise<number | null> {
  const ev = await runtime.deps.eventLog.findByIdem(
    conversationId,
    loopbackReadyRerunIdemKey(runId, callId),
  );
  return ev?.type === "permission_reviewed"
    ? (ev.payload.loopback?.readyRerunAttempt ?? null)
    : null;
}

function buildLoopbackBinding(
  facts: Awaited<ReturnType<SandboxOperationAuthority["previewCall"]>>,
  tool: ResolvedTool,
  call: ToolCall,
  input: unknown,
) {
  return {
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
}

function buildLoopbackReviewedEvent(
  runId: string,
  callId: string,
  attempt: number,
  binding: ReturnType<typeof buildLoopbackBinding>,
  serviceId: string,
  port: number,
  outcome: "allow" | "ask" | "deny",
  reason: string,
  decisionSource: "review-model" | "rule" | "full-access",
): AppendEvent {
  const candidate = {
    binding,
    permissionScope: { writeDirectories: [], hosts: [] },
    scopeKind: "loopback-port" as const,
    loopback: { service: serviceId, port },
  };
  return {
    type: "permission_reviewed",
    runId,
    idemKey: `permission_reviewed:loopback:${runId}:${callId}:${attempt}`,
    payload: {
      ...candidate,
      candidateHash: permissionScopeHash(candidate),
      outcome,
      reason,
      decisionSource,
      crossing: "loopback-port",
    },
  };
}

async function grantLoopbackPort(
  runtime: LoopbackRuntime,
  ctx: ToolStepContext,
  callId: string,
  toolKey: string,
  kept: KeptToolResultWithText,
  key: LoopbackGrantKey,
  attempt: number,
  binding: ReturnType<typeof buildLoopbackBinding>,
  hp: string,
  pre: readonly AppendEvent[],
  callAudit: CallAudit,
  source: "full-access" | "review-model",
  reason: string,
  decisionSource: "review-model" | "rule" | "full-access" = source,
): Promise<{ kind: "rerun"; notes: string[] } | { kind: "write"; notes: string[] }> {
  try {
    const locks = runtime.permissionLocks;
    if (!locks) throw new Error("Loopback authority is unavailable");
    const reviewEvent = buildLoopbackReviewedEvent(
      ctx.runId,
      callId,
      attempt,
      binding,
      key.serviceId,
      key.port,
      "allow",
      reason,
      decisionSource,
    );
    await withTransactionFencePrelude(
      () => locks.acquire(key, { kind: "admit" }),
      () =>
        runtime.grantLoopbackIn(
          ctx,
          callId,
          toolKey,
          kept,
          key,
          { runId: ctx.runId, callId, attempt },
          source,
          [reviewEvent, ...pre],
          callAudit,
        ),
    );
  } catch (e) {
    // A ceiling change during review or a full port set leaves the port closed.
    if (
      e instanceof LoopbackLimitError ||
      (e instanceof DeviceAccessError && e.code === "loopback_unavailable")
    ) {
      return {
        kind: "write",
        notes: [`[network] ${hp} is a local port on the device. ${e.message}`],
      };
    }
    throw e;
  }
  return { kind: "rerun", notes: [loopbackGrantedNote(key.port)] };
}

async function askOwnerForLoopback(
  runtime: LoopbackRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  toolKey: string,
  device: { deviceId: string; ownerAccountId: string },
  report: {
    deviceId: string;
    loopback: { serviceId: string; host: string; port: number };
    url: string | null;
    otherHosts: readonly { host: string; layer: NetworkBlockLayer }[];
  },
  database: boolean,
  hp: string,
  attempt: number,
  kept: KeptToolResultWithText,
  pre: readonly AppendEvent[],
  callAudit: CallAudit,
): Promise<LoopbackBlockedOutcome> {
  // The person: the device's owner, within the run's network asks; one ask per call.
  if ((await runtime.deps.approvals.networkForCall(ctx.runId, call.id)) !== null) {
    return { kind: "write", notes: [serviceAskedNote([hp])] };
  }
  const run = await runtime.deps.network?.grants.runState(ctx.runId, device.deviceId);
  if (run?.pending === true) return { kind: "write", notes: [otherAskPendingNote([hp])] };
  if ((run?.asks ?? 0) >= MAX_NETWORK_ASKS_PER_RUN) {
    return { kind: "write", notes: [tooManyNote([hp])] };
  }
  // Plan-only pass for other refused hosts reported alongside the loopback port, so their notes
  // and `network_blocked` event are kept when the loopback ask settles.
  let otherEvent: AppendEvent | null = null;
  let otherNotes: string[] = [];
  if (report.otherHosts.length > 0) {
    const other = await runtime.networkBlocked(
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
  const { content, outputId } = await keptContent(runtime, ctx, call.id, keptWithOther);
  const {
    text: _text,
    denialHint: _hint,
    ...rest
  } = keptWithOther as typeof keptWithOther & { denialHint?: DenialHint };
  const result: KeptToolResult = {
    ...rest,
    content: clipKept(content),
    ...(outputId !== undefined && { outputId }),
  };
  // The service's call ran: write display-only events and `tool.called` now, the result once the
  // ask settles.
  const written = await runtime.writeResultIn(
    ctx,
    call.id,
    toolKey,
    keptWithOther,
    otherEvent !== null ? [...pre, otherEvent] : [...pre],
    callAudit,
    [],
  );
  if (written.length > 0) {
    await runtime.deps.eventLog.notify(ctx.conversationId, Math.max(...written.map((e) => e.seq)));
  }
  const ask = await runtime.deps.approvals.requestLoopback({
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
      service: report.loopback.serviceId,
      url: report.url,
      port: report.loopback.port,
      database,
      attempt,
      result,
    },
  });
  return {
    kind: "wait",
    wait: approvalWait(ask),
    content: loopbackPendingNote(report.loopback.host, report.loopback.port),
  };
}

/**
 * A device service's loopback refusal (browser loopback port grants): the port of the person's
 * own device a service of an extension declaring `permissions.deviceAccess.loopbackPorts` was
 * refused. Refused by the device's ceilings, its provider or an unattended run -> a note
 * (`write`). A live grant the service had not applied yet -> the call runs again, once. Else the
 * conversation's permission profile decides (`approverForCrossing`, crossing `loopback-port`).
 */
export async function handleLoopbackBlocked(
  runtime: LoopbackRuntime,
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
  kept: KeptToolResultWithText,
  rerunning: boolean,
  pre: readonly AppendEvent[],
  callAudit: CallAudit,
): Promise<LoopbackBlockedOutcome> {
  const grants = runtime.loopbackGrants;
  const sandboxFacts = runtime.permissionFacts;
  const authority = runtime.permissionAuthority;
  const devices = runtime.deps.devices;
  if (!grants || !sandboxFacts || !authority || !devices) return { kind: "none" };
  // Only the device the call works in, and only its owner's own run.
  const device = await devices.reviewFacts(
    ctx.orgId,
    ctx.parent?.rootConversationId ?? ctx.conversationId,
    ctx.conversationId,
  );
  if (!device || device.deviceId !== report.deviceId || device.ownerAccountId !== ctx.accountId) {
    return { kind: "none" };
  }
  const use = {
    orgId: ctx.orgId,
    deviceId: device.deviceId,
    holderConversationId: ctx.conversationId,
    actor: { accountId: ctx.accountId, conversationId: ctx.conversationId, runId: ctx.runId },
    authority: runtime.loopbackAuthority(ctx),
  };
  let facts: Awaited<ReturnType<SandboxOperationAuthority["previewCall"]>>;
  try {
    facts = await authority.previewCall(use, { runId: ctx.runId, callId: call.id }, ctx.signal);
  } catch (err) {
    ctx.signal.throwIfAborted();
    runtime.deps.log.warn("cannot read the facts of a loopback refusal; noted as an address", {
      runId: ctx.runId,
      callId: call.id,
      err,
    });
    return { kind: "none" };
  }
  const { serviceId, host, port } = report.loopback;
  const hp = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
  // The effective profile's facts: an unattended run's escalation refusal names it.
  const sandbox = await sandboxFacts.deviceSandboxFacts(ctx.orgId, device.deviceId);
  const plan = planLoopbackAsk(
    { host, port },
    loopbackRefusal(sandbox.box, facts.escalationRefusal),
    facts.escalationRefusal == null,
  );
  if (plan.kind === "none") return { kind: "none" };
  // Refused before live grants are read: an unattended run is never approved by an earlier grant.
  if (plan.kind === "refused") return { kind: "write", notes: [plan.note] };

  const key: LoopbackGrantKey = {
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
  const binding = buildLoopbackBinding(facts, tool, call, input);
  if (live.some((g) => g.port === port)) {
    // Granted already (the panel, an earlier call): the service had not applied it yet, so the
    // call runs again once; refused again (or granted to this call), its result stands.
    if (rerunning || (await grants.forCall(ctx.runId, call.id)) !== null) {
      return { kind: "write", notes: [loopbackNotAppliedNote(port)] };
    }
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
    await runtime.writeResultIn(ctx, call.id, toolKey, kept, [readyEvent, ...pre], callAudit, []);
    return { kind: "rerun", notes: [] };
  }
  // A call that ran again after its grant is not decided again (the port was closed meanwhile).
  if (rerunning) return { kind: "write", notes: [serviceAskedNote([hp])] };

  const approver = approverForCrossing({
    profile: facts.profile,
    crossing: "loopback-port",
    subAgent: ctx.parent !== undefined,
  });
  if (approver === "none") {
    return grantLoopbackPort(
      runtime,
      ctx,
      call.id,
      toolKey,
      kept,
      key,
      attempt,
      binding,
      hp,
      pre,
      callAudit,
      "full-access",
      LOOPBACK_FULL_ACCESS_REASON,
    );
  }
  if (approver === "review-model" && runtime.deps.review?.reviewLoopbackPort) {
    const verdict = await runtime.deps.review.reviewLoopbackPort({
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
    if (verdict.decision === "allow") {
      return grantLoopbackPort(
        runtime,
        ctx,
        call.id,
        toolKey,
        kept,
        key,
        attempt,
        binding,
        hp,
        pre,
        callAudit,
        "review-model",
        verdict.reason,
        source,
      );
    }
    const reviewEvent = buildLoopbackReviewedEvent(
      ctx.runId,
      call.id,
      attempt,
      binding,
      serviceId,
      port,
      verdict.decision,
      verdict.reason,
      source,
    );
    await runtime.recordLoopbackReview(ctx, reviewEvent);
    if (verdict.decision === "deny") {
      return { kind: "write", notes: [loopbackReviewDeniedNote(port, verdict.reason)] };
    }
  }
  return askOwnerForLoopback(
    runtime,
    ctx,
    call,
    tool,
    input,
    toolKey,
    device,
    report,
    plan.database,
    hp,
    attempt,
    kept,
    pre,
    callAudit,
  );
}
