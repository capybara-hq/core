import { Inject, Injectable, Optional } from "@nestjs/common";
import { AutomationStore } from "../automations/store.js";
import { ConversationApprovalProfile } from "../conversations/approval-profile.js";
import { EventLog } from "../conversations/event-log.js";
import { ConversationLeakCheck } from "../conversations/leak-check.js";
import { DeviceSiteGrants } from "../device-access/site-grants.js";
import { DevicesService } from "../devices/devices.service.js";
import { ApiError } from "../errors.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { decisionSessionAccountId, type Principal } from "../identity/principal.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  queueAfterCommit,
  TransactionHost,
  withTransactionFencePrelude,
} from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { LockService } from "../infra/lock/lock.service.js";
import { WithLock } from "../infra/lock/with-lock.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { OrgLock } from "../orgs/org-lock.js";
import { SealedInputs } from "../platform/sealed-inputs.js";
import { RunResume } from "../runtime/run-jobs.js";
import { LoopbackGrants } from "../sandbox/loopback-grants.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionCallGrants } from "../sandbox/permission-call-grants.js";
import type { DevicePrivateHosts } from "../sandbox/private-hosts.js";
import { DEVICE_PRIVATE_HOSTS } from "../sandbox/private-hosts.token.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { decideCommandFlow, decideGitFlow } from "./approvals/decide-git-command.js";
import {
  decideLoopbackInCore,
  decideNetworkFlow,
  decideSiteInCore,
  settleLoopbackAsksFlow,
} from "./approvals/decide-network.js";
import { decidePrivateAskCore, type PrivateAskAutoDecision } from "./approvals/decide-private.js";
import { decideTxCore } from "./approvals/decide-tx.js";
import { announceDecided, commandSubject, latestForCall } from "./approvals/helpers.js";
import {
  cancelPendingForCore,
  cancelPendingInCore,
  expireInCore,
  listGrantsCore,
  pendingConversationsForCore,
  revokeGrantInCore,
  skipNetworkInCore,
} from "./approvals/lifecycle.js";
import {
  type ApprovalsDeps,
  type CommandDecision,
  type DecideOutcome,
  type GitDecision,
  type NetworkDecision,
  notFound,
} from "./approvals/records.js";
import { requestCommandInCore, validateCommandAsk } from "./approvals/request-command.js";
import {
  requestGitInCore,
  requestNetworkInCore,
  requestSecureInputInCore,
  requestToolInCore,
  validateGitAsk,
  validateLoopbackAsk,
  validateNetworkAsk,
  validateSecureInputRequest,
} from "./approvals/requests.js";
import type {
  ApprovalRecord,
  ApprovalRequestInput,
  ApprovalStatus,
  ApprovalView,
  CommandAskInput,
  DecisionInput,
  DecisionVia,
  GitAskInput,
  LoopbackAskInput,
  NetworkAskInput,
  SecureInputRequestInput,
  SiteAskDetail,
  SiteAskInput,
  ToolGrantView,
} from "./approvals/types.js";
import { describeApproval, getApproval, listApprovals } from "./approvals/views.js";
import { ToolRegistry } from "./registry.js";

export { networkAskHosts, publicRecord } from "./approvals/records.js";
export * from "./approvals/types.js";

/**
 * Tool call approvals: creating asks (called by the loop), listing / viewing / deciding (HTTP),
 * and listing / revoking standing "always allow" tool grants.
 * All state lives in PostgreSQL: decisions lock the approval row with `SELECT ... FOR UPDATE`
 * inside a transaction so concurrent multi-replica decisions allow exactly one winner.
 *
 * A decision resumes its waiting run in the decision's transaction (`RunResume.resumeIn`, after the
 * decided row: lock order approval, then run; transactional outbox spec §6). It is announced after
 * the commit as the domain event `approval.decided` (exactly once: only the decision that changed
 * the row from pending; no kernel subscriber: the IM card update is owed by the `approval_decided`
 * append, transactional outbox spec §8.1). Events are appended in the context's transaction
 * (`EventLog.appendIn`) and published after the commit.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(EventLog) private readonly eventLog: Pick<EventLog, "appendIn" | "notify">,
    @Inject(KernelEvents) private readonly events: Pick<KernelEvents, "emit">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(AutomationStore)
    private readonly automations: Pick<AutomationStore, "addGrant">,
    /** A trial approval is kept only for a tool the task may hold as a grant (its agent's tools). */
    @Inject(ToolRegistry) private readonly registry: Pick<ToolRegistry, "forAgent">,
    /** One decision of a network ask at a time, across replicas. */
    @Inject(LockService) readonly lockService: LockService,
    /** A decision resumes its waiting run in the decision's transaction. */
    @Inject(RunResume) private readonly resumes: Pick<RunResume, "resumeIn">,
    /** An entered person value seen in the conversation is refused (§4.5). */
    @Inject(ConversationLeakCheck)
    private readonly leakCheck: Pick<ConversationLeakCheck, "leaked">,
    /** A person's entered values are sealed in the decision's transaction (§4.3). */
    @Inject(SealedInputs) private readonly sealed: Pick<SealedInputs, "sealIn">,
    @Inject(DevicesService)
    private readonly devices: Pick<
      DevicesService,
      "lockSiteApprovalSubject" | "needsOwnerDecision" | "supportsOwnerOperation"
    >,
    /** Every insert and status change publishes `inbox` to whoever the approval asks. */
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
    @Optional()
    @Inject(PermissionAuthorityLock)
    private readonly permissionLocks?: PermissionAuthorityLock,
    @Optional()
    @Inject(PermissionCallGrants)
    private readonly permissionGrants?: PermissionCallGrants,
    /** A loopback port ask's approval writes the root conversation's grant (absent: refused). */
    @Optional()
    @Inject(LoopbackGrants)
    private readonly loopback?: Pick<LoopbackGrants, "grantIn" | "refusalNow" | "liveLockedIn">,
    @Optional()
    @Inject(DeviceSiteGrants)
    private readonly site?: DeviceSiteGrants,
    @Optional()
    @Inject(OrgLock)
    private readonly orgLock?: OrgLock,
    @Optional()
    @Inject(ExtensionRegistry)
    private readonly extensions?: Pick<ExtensionRegistry, "current">,
    /** A person's "Allow on this device" of a private address remembers it on the device. */
    @Optional()
    @Inject(DEVICE_PRIVATE_HOSTS)
    private readonly privateHosts?: Pick<DevicePrivateHosts, "rememberLocked">,
    @Optional()
    @Inject(ServiceNetworks)
    private readonly networks?: ServiceNetworks,
    @Optional()
    @Inject(ConversationApprovalProfile)
    private readonly profiles?: ConversationApprovalProfile,
    @Optional() @Inject(OutboxService) private readonly outbox?: OutboxService,
  ) {}

  private deps(): ApprovalsDeps {
    return {
      db: this.db,
      config: this.config,
      eventLog: this.eventLog,
      events: this.events,
      automations: this.automations,
      registry: this.registry,
      resumes: this.resumes,
      leakCheck: this.leakCheck,
      sealed: this.sealed,
      devices: this.devices,
      hints: this.hints,
      permissionLocks: this.permissionLocks,
      permissionGrants: this.permissionGrants,
      loopback: this.loopback,
      site: this.site,
      orgLock: this.orgLock,
      extensions: this.extensions,
      privateHosts: this.privateHosts,
      networks: this.networks,
      profiles: this.profiles,
      outbox: this.outbox,
    };
  }

  /** Create a pending tool approval and its `approval_requested` event in one transaction. */
  async request(input: ApprovalRequestInput): Promise<ApprovalRecord> {
    if (input.requestedFor === null && input.approverRole === null) {
      throw new Error("approval requires requestedFor or approverRole");
    }
    const { record, toSeq } = await this.requestIn(input);
    if (toSeq !== null) await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  private requestIn(
    input: ApprovalRequestInput,
  ): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
    return requestToolInCore(this.deps(), input);
  }

  /** Create a pending secure input request and its `approval_requested` event in one transaction. */
  async requestSecureInput(input: SecureInputRequestInput): Promise<ApprovalRecord> {
    validateSecureInputRequest(input);
    const { record, toSeq } = await this.requestSecureInputIn(input);
    if (toSeq !== null) await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  private requestSecureInputIn(
    input: SecureInputRequestInput,
  ): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
    return requestSecureInputInCore(this.deps(), input);
  }

  /** Create a pending network ask and its `approval_requested` event in one transaction. */
  async requestNetwork(input: NetworkAskInput): Promise<ApprovalRecord> {
    await validateNetworkAsk(this.deps(), input);
    const { record, toSeq } = await this.requestNetworkIn(input);
    if (toSeq !== null) {
      if (record.status === "approved") await announceDecided(this.deps(), record, toSeq);
      else await this.eventLog.notify(record.conversationId, toSeq);
    }
    return record;
  }

  /** Create a pending loopback port ask and its `approval_requested` event in one transaction. */
  async requestLoopback(input: LoopbackAskInput): Promise<ApprovalRecord> {
    validateLoopbackAsk(input);
    const { record, toSeq } = await this.requestNetworkIn({ ...input, scopes: ["session"] });
    if (toSeq !== null) await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  async requestSiteAccess(
    input: SiteAskInput,
    recordReview: () => Promise<void>,
  ): Promise<ApprovalRecord> {
    await recordReview();
    const { record, toSeq } = await this.requestNetworkIn(input);
    if (toSeq !== null) queueAfterCommit(() => this.eventLog.notify(record.conversationId, toSeq));
    return record;
  }

  @Transactional()
  private requestNetworkIn(
    input: NetworkAskInput | SiteAskInput | (LoopbackAskInput & { scopes: ["session"] }),
  ): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
    return requestNetworkInCore(this.deps(), input);
  }

  /** Create a pending git push ask and its `approval_requested` event in one transaction. */
  async requestGit(input: GitAskInput): Promise<ApprovalRecord> {
    validateGitAsk(input);
    const { record, toSeq } = await this.requestGitIn(input);
    if (toSeq !== null) await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  private requestGitIn(
    input: GitAskInput,
  ): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
    return requestGitInCore(this.deps(), input);
  }

  /** Create a pending command review ask and its `approval_requested` event in one transaction. */
  async requestCommand(input: CommandAskInput): Promise<ApprovalRecord> {
    validateCommandAsk(input);
    const subject = await commandSubject(
      this.deps(),
      input.orgId,
      input.conversationId,
      input.detail.deviceId,
    );
    const permissionLocks = this.permissionLocks;
    const { record, toSeq } = permissionLocks
      ? await withTransactionFencePrelude(
          () => permissionLocks.acquire(subject, { kind: "admit" }),
          () => this.requestCommandIn(input),
        )
      : await this.requestCommandIn(input);
    if (toSeq !== null) await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  private requestCommandIn(
    input: CommandAskInput,
  ): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
    return requestCommandInCore(this.deps(), input);
  }

  /** Approvals the current user can handle (newest first); `status` defaults to all. */
  list(orgId: string, accountId: string, status?: ApprovalStatus): Promise<ApprovalView[]> {
    return listApprovals(this.deps(), orgId, accountId, status);
  }

  /** Approval detail; throws `approval.not_found` when the current user cannot handle it. */
  get(orgId: string, id: string, accountId: string, principal?: Principal): Promise<ApprovalView> {
    const session =
      principal?.kind === "user" &&
      principal.via === "session" &&
      !!principal.sessionId &&
      principal.account.id === accountId;
    return getApproval(this.deps(), orgId, id, accountId, session);
  }

  /** Human decisions only. Panel grant settlement and automated review have separate entry points
   * and cannot produce session evidence. Recheck the decider's authority under the approval lock. */
  async decide(
    orgId: string,
    id: string,
    principal: Principal,
    body: DecisionInput,
  ): Promise<ApprovalRecord> {
    const accountId = decisionSessionAccountId(principal);
    const kind = await this.db
      .selectFrom("approvals")
      .select("kind")
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!kind) throw notFound();
    if (kind.kind === "network") {
      return this.decideNetwork(orgId, id, accountId, body, undefined, "web", {}, accountId);
    }
    if (body.hosts !== undefined) {
      throw new ApiError("validation_failed", "hosts are only for network asks", [
        { path: "hosts", message: "Only a network ask takes hosts" },
      ]);
    }
    if (kind.kind === "git") {
      return decideGitFlow(
        this.deps(),
        orgId,
        id,
        accountId,
        body,
        undefined,
        "web",
        (o, i, a, b, tok, g) => this.decideIn(o, i, a, b, tok, undefined, g),
      );
    }
    if (kind.kind === "command") {
      return decideCommandFlow(
        this.deps(),
        orgId,
        id,
        accountId,
        body,
        undefined,
        "web",
        accountId,
        (o, i, a, b, tok, cmd, sess) =>
          this.decideIn(o, i, a, b, tok, undefined, undefined, cmd, sess),
      );
    }
    const outcome = await this.decideToolIn(orgId, id, accountId, body);
    // a leak refusal committed only the leaked paths (the approval stays pending), then refuses
    if ("leaked" in outcome) {
      throw new ApiError(
        "approval.input_leaked",
        "This value appeared in the conversation, so it counts as leaked. Create a new one at the provider and enter that.",
        [{ fields: outcome.leaked }],
      );
    }
    await announceDecided(this.deps(), outcome.record, outcome.toSeq);
    return outcome.record;
  }

  /**
   * Decide one ask at a time across replicas. Revalidate the current owner, session and
   * request shape before refusing historical public approvals. Denials can still settle.
   */
  @WithLock({ key: "network-ask-#{1}", ttl: 60_000, waitTimeout: 45_000 })
  private decideNetwork(
    orgId: string,
    id: string,
    accountId: string,
    body: DecisionInput,
    actorTokenId: string | undefined,
    via: DecisionVia,
    opts: { panelGrantOnly?: boolean } = {},
    sessionAccountId?: string,
  ): Promise<ApprovalRecord> {
    return decideNetworkFlow(
      this.deps(),
      orgId,
      id,
      accountId,
      body,
      actorTokenId,
      via,
      opts,
      sessionAccountId,
      {
        decideIn: (o, i, a, b, tok, net, sess) =>
          this.decideIn(o, i, a, b, tok, net, undefined, undefined, sess),
        decideSiteIn: (o, ask, detail, a, b, v) => this.decideSiteIn(o, ask, detail, a, b, v),
        decideLoopbackIn: (o, i, a, b, net, dev, root, grant) =>
          this.decideLoopbackIn(o, i, a, b, net, dev, root, grant),
      },
    );
  }

  /** Automatic decision of a private address ask (review model, Full access, or task delegation). */
  async decidePrivateAskAutomatically(
    orgId: string,
    id: string,
    decision: { approve: boolean; source: "review-model" | "full-access"; reason: string },
  ): Promise<void> {
    const decided = await this.decidePrivateAskIn(orgId, id, decision);
    if (decided !== null) await announceDecided(this.deps(), decided.record, decided.toSeq);
  }

  @Transactional()
  private decidePrivateAskIn(
    orgId: string,
    id: string,
    decision: PrivateAskAutoDecision,
  ): Promise<{ record: ApprovalRecord; toSeq: number } | null> {
    return decidePrivateAskCore(this.deps(), orgId, id, decision);
  }

  @Transactional({ propagation: "requires_new" })
  private decideSiteIn(
    orgId: string,
    ask: ApprovalRecord,
    detail: SiteAskDetail,
    accountId: string,
    body: DecisionInput,
    via: DecisionVia,
  ): Promise<{ record: ApprovalRecord; toSeq: number }> {
    return decideSiteInCore(
      this.deps(),
      orgId,
      ask,
      detail,
      accountId,
      body,
      via,
      (o, i, a, b, tok, net) => this.decideTx(o, i, a, b, tok, net),
    );
  }

  /** Settle pending loopback asks for a port granted from the browser panel. */
  settleLoopbackAsks(
    orgId: string,
    accountId: string,
    key: { deviceId: string; serviceId: string; rootConversationId: string; port: number },
  ): Promise<{ approved: number; failed: { approvalId: string; err: unknown }[] }> {
    return settleLoopbackAsksFlow(this.deps(), orgId, accountId, key, (approvalId) =>
      this.decideNetwork(
        orgId,
        approvalId,
        accountId,
        { decision: "approve", scope: "session" },
        undefined,
        "web",
        { panelGrantOnly: true },
      ),
    );
  }

  @Transactional({ propagation: "requires_new" })
  private decideLoopbackIn(
    orgId: string,
    id: string,
    accountId: string,
    body: DecisionInput,
    network: NetworkDecision,
    deviceId: string,
    rootConversationId: string,
    grant: () => Promise<unknown>,
  ): Promise<{ record: ApprovalRecord; toSeq: number }> {
    return decideLoopbackInCore(
      this.deps(),
      orgId,
      id,
      accountId,
      body,
      network,
      deviceId,
      rootConversationId,
      grant,
      (o, i, a, b, tok, net) => this.decideTx(o, i, a, b, tok, net),
    );
  }

  // its own transaction (as the legacy one was): `approval.decided` is emitted only after the
  // decision committed, even when a caller has a transaction open
  @Transactional({ propagation: "requires_new" })
  private decideIn(
    orgId: string,
    id: string,
    accountId: string,
    body: DecisionInput,
    actorTokenId: string | undefined,
    network?: NetworkDecision,
    git?: GitDecision,
    command?: CommandDecision,
    sessionAccountId?: string,
  ): Promise<{ record: ApprovalRecord; toSeq: number }> {
    return this.decideTx(
      orgId,
      id,
      accountId,
      body,
      actorTokenId,
      network,
      git,
      command,
      command?.via ?? network?.via ?? "web",
      sessionAccountId,
    ).then((o) => {
      // only a secure input takes inputs (refused for every other kind before)
      if ("leaked" in o) {
        throw new Error(`approval ${id}: a leak outcome outside a secure input request`);
      }
      return o;
    });
  }

  /** A tool ask's or a secure input's decision in its own transaction. */
  @Transactional({ propagation: "requires_new" })
  private decideToolIn(
    orgId: string,
    id: string,
    sessionAccountId: string,
    body: DecisionInput,
  ): Promise<DecideOutcome> {
    return this.decideTx(
      orgId,
      id,
      sessionAccountId,
      body,
      undefined,
      undefined,
      undefined,
      undefined,
      "web",
      sessionAccountId,
    );
  }

  @Transactional({ propagation: "mandatory" })
  private decideTx(
    orgId: string,
    id: string,
    accountId: string,
    body: DecisionInput,
    actorTokenId: string | undefined,
    network?: NetworkDecision,
    git?: GitDecision,
    command?: CommandDecision,
    via: DecisionVia = "web",
    sessionAccountId?: string,
  ): Promise<DecideOutcome> {
    return decideTxCore(
      this.deps(),
      orgId,
      id,
      accountId,
      body,
      actorTokenId,
      network,
      git,
      command,
      via,
      sessionAccountId,
    );
  }

  /** Detail without decider authorization (kernel-internal for IM cards); HTTP routes use {@link get}. */
  describe(id: string): Promise<ApprovalView | null> {
    return describeApproval(this.deps(), id);
  }

  /** Latest tool approval for a call (highest attempt, excluding network asks); null if none. */
  forCall(runId: string, callId: string): Promise<ApprovalRecord | null> {
    return latestForCall(this.deps(), runId, callId, "tool");
  }

  /** The latest secure input request of a tool call (highest attempt); null when it has none. */
  secureInputForCall(runId: string, callId: string): Promise<ApprovalRecord | null> {
    return latestForCall(this.deps(), runId, callId, "secure_input");
  }

  /** The network ask of a tool call (at most one per call); null when it has none. */
  networkForCall(runId: string, callId: string): Promise<ApprovalRecord | null> {
    return latestForCall(this.deps(), runId, callId, "network");
  }

  /** The git push ask of a tool call (at most one per call); null when it has none. */
  gitForCall(runId: string, callId: string): Promise<ApprovalRecord | null> {
    return latestForCall(this.deps(), runId, callId, "git");
  }

  /** The command review ask of a tool call (at most one per call); null when it has none. */
  commandForCall(runId: string, callId: string): Promise<ApprovalRecord | null> {
    return latestForCall(this.deps(), runId, callId, "command");
  }

  /** Expire a pending approval if its deadline has passed (called by `Waits` timeout job). */
  async expire(id: string): Promise<{
    outcome: "expired" | "not_due" | "settled";
    record?: ApprovalRecord;
  }> {
    const r = await this.expireIn(id);
    if ("toSeq" in r && r.toSeq !== undefined && r.record) {
      await this.eventLog.notify(r.record.conversationId, r.toSeq);
    }
    return r.record ? { outcome: r.outcome, record: r.record } : { outcome: r.outcome };
  }

  @Transactional()
  private expireIn(id: string): Promise<{
    outcome: "expired" | "not_due" | "settled";
    record?: ApprovalRecord;
    toSeq?: number;
  }> {
    return expireInCore(this.deps(), id);
  }

  /** Cancel all pending approvals for a run in the caller's transaction (`mandatory`). */
  @Transactional({ propagation: "mandatory" })
  cancelPendingIn(runId: string): Promise<ApprovalRecord[]> {
    return cancelPendingInCore(this.deps(), runId);
  }

  /** Conversations of `orgId` holding a pending approval `accountId` is asked to decide. */
  pendingConversationsFor(orgId: string, accountId: string): Promise<string[]> {
    return pendingConversationsForCore(this.deps(), orgId, accountId);
  }

  /** Cancel pending approvals of `orgId` asked of `accountId` in `conversationIds` (`mandatory`). */
  @Transactional({ propagation: "mandatory" })
  cancelPendingFor(
    orgId: string,
    accountId: string,
    conversationIds: readonly string[],
  ): Promise<{ records: ApprovalRecord[]; seqs: Map<string, number> }> {
    return cancelPendingForCore(this.deps(), orgId, accountId, conversationIds);
  }

  /** Skip pending network and git asks closed by `authorAccountId`'s new message (`mandatory`). */
  @Transactional({ propagation: "mandatory" })
  skipNetworkIn(
    conversationId: string,
    authorAccountId: string,
  ): Promise<{ records: ApprovalRecord[]; seqs: Map<string, number> }> {
    return skipNetworkInCore(this.deps(), conversationId, authorAccountId);
  }

  /** Standing "always allow" grants for `accountId` in `orgId`. */
  listGrants(orgId: string, accountId: string): Promise<ToolGrantView[]> {
    return listGrantsCore(this.deps(), orgId, accountId);
  }

  /** Revoke one standing grant for `accountId` (idempotent when missing). */
  async revokeGrant(
    orgId: string,
    accountId: string,
    agentId: string,
    toolKey: string,
    actorTokenId?: string,
  ): Promise<void> {
    await this.revokeGrantIn(orgId, accountId, agentId, toolKey, actorTokenId);
  }

  @Transactional()
  private revokeGrantIn(
    orgId: string,
    accountId: string,
    agentId: string,
    toolKey: string,
    actorTokenId: string | undefined,
  ): Promise<void> {
    return revokeGrantInCore(this.deps(), orgId, accountId, agentId, toolKey, actorTokenId);
  }
}
