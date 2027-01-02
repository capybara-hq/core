import { Inject, Injectable } from "@nestjs/common";
import { AgentLookup } from "../agents/agent-lookup.js";
import type { KernelConfig } from "../config/schema.js";
import {
  ConversationDevices,
  type NewConversationDevice,
} from "../devices/conversation-devices.js";
import { DeviceProjectFilesService } from "../devices/device-project-files.service.js";
import { DeviceProjectsService } from "../devices/device-projects.service.js";
import { ExtensionPointDefaults } from "../extensions/point-defaults.js";
import { LibraryFilesService } from "../files/library-files.service.js";
import type { PersonRef } from "../identity/account-avatar.js";
import { InboxItemsService } from "../inbox/inbox-items.service.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { OrgLock } from "../orgs/org-lock.js";
import { ProviderRegistry } from "../runtime/providers.js";
import { RunControl as RunControlService } from "../runtime/run-control.js";
import { RunDeletion } from "../runtime/run-deletion.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { type RenderedInvocation, SkillInvoker } from "../skills/invoke.js";
import { ApprovalsService } from "../tools/approvals.service.js";
import { ConnectorContent } from "../tools/connector-content.js";
import { MentionableConnectorsService } from "../tools/mentionable-connectors.js";
import { QuestionsService } from "../tools/questions.service.js";
import { ConversationAccess } from "./access.js";
import type { AgentTreeNode } from "./agent-tree.js";
import type {
  GroupOptions,
  GroupsPage,
  HistoryPage,
  SidebarOptions,
} from "./conversation-lists.js";
import { ConversationLocations, type LocationRef } from "./conversation-locations.js";
import { EventLog } from "./event-log.js";
import { peopleOfEvents } from "./event-people.js";
import type { ConversationEvent, LogContentBlock } from "./events.js";
import { TargetIcons } from "./external/target-icons.js";
import { PermissionProfilesService } from "./permission-profiles.service.js";
import type { Selection } from "./selection.js";
import {
  createConversationInTx,
  createConversationTx,
  createWithMessageFlow,
} from "./service/create.js";
import {
  expireForRetentionFlow,
  markDeletedTx,
  readDeletionSubject,
  removeConversation,
  renameConversation,
  setArchivedConversation,
  tombstoneForErasureTx,
  writeArchiveTx,
} from "./service/lifecycle.js";
import {
  listConversationGroups,
  listConversationSubagents,
  listMineConversations,
} from "./service/lists.js";
import {
  announceSkippedFlow,
  bindFilesInTx,
  checkPickFlow,
  planModelSwitch,
  postInTx,
  postUserMessageFlow,
  prepareQueuedSkillFlow,
  prepareSkillFlow,
  skipWaitsInTx,
  writeMessageTx,
} from "./service/messages.js";
import {
  attachLocalDetail,
  getConversation,
  getWithOwnerTx,
  listConversationEvents,
  listConversationEventsBefore,
  listEventsWithPeopleTx,
  ownedConversation,
  readConversationAgentTree,
  readConversationUsage,
  readPerson,
  readSandboxConversationOf,
  writableConversation,
} from "./service/read.js";
import { abortConversation, compactConversation, holdTreeTx } from "./service/runs.js";
import { readSingleConversationRef, resolveExtraFlow } from "./service/tokens.js";
import type {
  ConversationRefMeta,
  ConversationsHost,
  ConversationView,
  CreateInConv,
  DeletionExpiry,
  DeletionSubject,
  InternalMessageOptions,
  ListMineOptions,
  MessageAgentContext,
  NewConversationOptions,
  ProjectFilesTarget,
  ReplySkips,
  ResolvedExtra,
  RunControl,
  SubagentView,
  UsageTotals,
  UserMessageInput,
} from "./service/types.js";

export { MAX_PROJECT_FILES } from "../devices/device-project-files.service.js";
export {
  type ConversationGroup,
  type ConversationTargetRef,
  escapeLike,
} from "./conversation-lists.js";
export { userMessageIdemKey } from "./idem-keys.js";
export {
  projectFileText,
  toTargetView,
  toView,
  viewColumns,
  withFileLines,
} from "./service/sql-helpers.js";
export {
  CONVERSATION_TITLE_MAX_CHARS,
  type ConnectorMention,
  type ConversationAgent,
  type ConversationListRow,
  type ConversationRefMeta,
  type ConversationView,
  EVENTS_TURN_EXTEND,
  type ExternalConversationView,
  type InternalMessageOptions,
  type MessageAgentContext,
  type NewConversationOptions,
  NO_REPLY_SKIPS,
  type ProjectFilesTarget,
  type ProjectState,
  type ReplySkips,
  type ResolvedExtra,
  type RunControl,
  type SubagentView,
  type UsageTotals,
  type UserMessageInput,
} from "./service/types.js";

/**
 * Conversations: visible only to the owner; every access re-checks live that the agent is still
 * available to the owner (spec 3.6 R5), treating unavailable conversations as missing
 * (`conversation.not_found`).
 */
@Injectable()
export class ConversationsService {
  constructor(
    @Inject(PermissionProfilesService)
    private readonly permissions: Pick<
      PermissionProfilesService,
      "preflightInitial" | "initialize" | "lockInitial" | "defaultProfile"
    >,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(EventLog) private readonly eventLog: EventLog,
    @Inject(OrgLock) private readonly orgLock: Pick<OrgLock, "lockAndAuthorize" | "precheck">,
    @Inject(AgentLookup) private readonly agents: Pick<AgentLookup, "get" | "forConversation">,
    @Inject(ConversationAccess) private readonly access: Pick<ConversationAccess, "isAccessible">,
    /** Starts and stops the conversation's runs. */
    @Inject(RunControlService) private readonly runs: RunControl,
    /** Resolves a switched-to model and its declared parameters (UI refresh B). */
    @Inject(ProviderRegistry)
    private readonly providers: Pick<ProviderRegistry, "resolve" | "list">,
    /** Reads `@` resources with the sender's credentials. */
    @Inject(ConnectorContent)
    private readonly content: Pick<ConnectorContent, "readResources">,
    /** Attaches the sender's library files to the conversation in the message's transaction. */
    @Inject(LibraryFilesService)
    private readonly libraryFiles: Pick<
      LibraryFilesService,
      "attachForMessage" | "labelsFor" | "checkMessageFileCount"
    >,
    /** Renders a person's skill invocation (phase D). */
    @Inject(SkillInvoker) private readonly invoker: Pick<SkillInvoker, "prepare">,
    /** Stops a deleted conversation's background tasks. */
    @Inject(RunDeletion)
    private readonly deletion: Pick<RunDeletion, "stopTree">,
    /** The device a new conversation is bound to (environments spec §4.1 item 1). */
    @Inject(ConversationDevices)
    private readonly devices: Pick<ConversationDevices, "forNew">,
    /** The project of that device a new conversation is bound to (project root design §4.3). */
    @Inject(DeviceProjectsService)
    private readonly projects: Pick<DeviceProjectsService, "resolveForBinding">,
    /** Checks a message's referenced project files on the device (composer menus §5). */
    @Inject(DeviceProjectFilesService)
    private readonly projectFiles: Pick<DeviceProjectFilesService, "statAll">,
    /** A starter's message skips the run's pending questions (reply-while-question spec §8.1). */
    @Inject(QuestionsService)
    private readonly questions: Pick<QuestionsService, "skipPendingIn">,
    /** ... and its pending network asks (network ask-to-allow spec §6.7). */
    @Inject(ApprovalsService)
    private readonly approvals: Pick<ApprovalsService, "skipNetworkIn">,
    @Inject(KernelEvents) private readonly events: Pick<KernelEvents, "emit">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(ServiceNetworks) private readonly grantNetworks: Pick<ServiceNetworks, "invalidate">,
    /** Owes the snapshot deletions of the shares a deletion revokes (file sharing spec §9). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    /** The agent's tools for a message naming connectors or resources (inline tokens §3.4). */
    @Inject(MentionableConnectorsService)
    private readonly mentions: Pick<MentionableConnectorsService, "resolveForMessage">,
    /** Which extensions serve `conversation-target@1` in the org (external conversations). */
    @Inject(ExtensionPointDefaults)
    private readonly points: Pick<ExtensionPointDefaults, "serves" | "providersFor">,
    /** A deleted external conversation's open request items are resolved with it. */
    @Inject(InboxItemsService)
    private readonly inbox: Pick<InboxItemsService, "resolveKernelItems">,
    @Inject(TargetIcons) private readonly targetIcons: Pick<TargetIcons, "resolve">,
    @Inject(ConversationLocations)
    private readonly locations: Pick<ConversationLocations, "scope" | "validatePick">,
    @Inject(KernelConfigService)
    private readonly config: { get(): Pick<KernelConfig, "directChat"> },
  ) {}

  /** Live facade view backed by `this`, preserving `@Transactional` boundaries and test seams. */
  private host(): ConversationsHost {
    return {
      directChatEnabled: this.config.get().directChat,
      permissions: this.permissions,
      db: this.db,
      eventLog: this.eventLog,
      orgLock: this.orgLock,
      agents: this.agents,
      access: this.access,
      runs: this.runs,
      providers: this.providers,
      content: this.content,
      libraryFiles: this.libraryFiles,
      invoker: this.invoker,
      deletion: this.deletion,
      devices: this.devices,
      projects: this.projects,
      projectFiles: this.projectFiles,
      questions: this.questions,
      approvals: this.approvals,
      events: this.events,
      txHost: this.txHost,
      ceilings: this.ceilings,
      grantNetworks: this.grantNetworks,
      outbox: this.outbox,
      mentions: this.mentions,
      points: this.points,
      inbox: this.inbox,
      targetIcons: this.targetIcons,
      locations: this.locations,
      createIn: (c, i, n, e, iv, int) => this.createIn(c, i, n, e, iv, int),
      writeArchive: (o, c, a, ar, d) => this.writeArchive(o, c, a, ar, d),
      deletionSubject: (o, c) => this.deletionSubject(o, c),
      markDeleted: (o, c, a, l, ex, er) => this.markDeleted(o, c, a, l, ex, er),
      get: (o, c, v) => this.get(o, c, v),
      owned: (o, c, a) => this.owned(o, c, a),
      writable: (o, c, a) => this.writable(o, c, a),
      isAccessible: (o, c, v) => this.isAccessible(o, c, v),
      eventPeople: (ev) => this.eventPeople(ev),
      person: (a) => this.person(a),
      listEvents: (o, c, v, af, l) => this.listEvents(o, c, v, af, l),
      listEventsBefore: (o, c, v, bf, l) => this.listEventsBefore(o, c, v, bf, l),
      postIn: (o, c, a, i, n, e, iv, ex) => this.postIn(o, c, a, i, n, e, iv, ex),
      planSwitch: (o, ag, cur, i, direct) => planModelSwitch(this.host(), o, ag, cur, i, direct),
      skipWaitsIn: (c, a, s) => this.skipWaitsIn(c, a, s),
      announceSkipped: (sk) => this.announceSkipped(sk),
      writeMessage: (o, c, a, i, n, e, b, iv, int) =>
        this.writeMessage(o, c, a, i, n, e, b, iv, int),
      prepareSkill: (o, a, agId, w, ag, i) => prepareSkillFlow(this.host(), o, a, agId, w, ag, i),
      resolveExtra: (o, a, i, t, ctx) => this.resolveExtra(o, a, i, t, ctx),
      readConversationRef: (o, a, id) => this.readConversationRef(o, a, id),
      bindIn: (o, c, a, f, l) => this.bindIn(o, c, a, f, l),
      holdTree: (c) => this.holdTree(c),
    };
  }

  /** Creates an empty conversation bound to its device and optional project. */
  @Transactional()
  async create(
    orgId: string,
    accountId: string,
    agentId: string,
    pick: NewConversationDevice = {},
    opts: NewConversationOptions,
  ): Promise<ConversationView> {
    return createConversationTx(this.host(), orgId, accountId, agentId, pick, opts);
  }

  /**
   * Atomically store the conversation and first events, then queue the run. Replay the same
   * clientMessageId before checking new bindings. A permission-bearing request also pins its
   * choices, including any sidebar reference. The returned events seed the complete initial log.
   */
  async createWithMessage(
    orgId: string,
    accountId: string,
    agentId: string | null,
    input: UserMessageInput & { clientMessageId: string },
    pick: NewConversationDevice & { locationRef?: LocationRef; projectBinding?: string } = {},
    internal: InternalMessageOptions & NewConversationOptions,
  ): Promise<{
    conversation: ConversationView;
    event: ConversationEvent;
    events: ConversationEvent[];
    created: boolean;
  }> {
    return createWithMessageFlow(this.host(), orgId, accountId, agentId, input, pick, internal);
  }

  // its own transaction: the caller notifies and publishes after the commit
  @Transactional({ propagation: "requires_new" })
  private async createIn(
    conv: CreateInConv,
    input: UserMessageInput & { clientMessageId: string },
    next: Selection | null,
    extra: ResolvedExtra,
    invoked: RenderedInvocation | undefined,
    internal: InternalMessageOptions & NewConversationOptions,
  ): Promise<ConversationEvent[] | undefined> {
    return createConversationInTx(this.host(), conv, input, next, extra, invoked, internal);
  }

  /** Renames a conversation (owner only): `title_source = 'manual'`, publishes `changed: title`. */
  async rename(
    orgId: string,
    conversationId: string,
    accountId: string,
    title: string,
  ): Promise<ConversationView> {
    return renameConversation(this.host(), orgId, conversationId, accountId, title);
  }

  /** Archives or unarchives a conversation (owner only), withdrawing authority when archived. */
  async setArchived(
    orgId: string,
    conversationId: string,
    accountId: string,
    archived: boolean,
  ): Promise<ConversationView> {
    return setArchivedConversation(this.host(), orgId, conversationId, accountId, archived);
  }

  @Transactional()
  private async writeArchive(
    orgId: string,
    conversationId: string,
    accountId: string,
    archived: boolean,
    deviceId: string | null,
  ): Promise<ConversationView> {
    return writeArchiveTx(this.host(), orgId, conversationId, accountId, archived, deviceId);
  }

  /** Soft-deletes a conversation (owner only), revoking authority and stopping its tree. */
  async remove(orgId: string, conversationId: string, accountId: string): Promise<void> {
    return removeConversation(this.host(), orgId, conversationId, accountId);
  }

  /** Tombstones one root inside a fenced org or account erasure transaction. */
  @Transactional({ propagation: "mandatory" })
  async tombstoneForErasure(
    orgId: string,
    rootId: string,
    accountId: string,
    inaccessibleSince: Date,
  ): Promise<boolean> {
    return tombstoneForErasureTx(this.host(), orgId, rootId, accountId, inaccessibleSince);
  }

  /** Re-admit an expiry candidate found by a sweep. The root may already have disappeared. */
  async expireForRetention(
    orgId: string,
    conversationId: string,
    cutoff: Date,
    claimScan?: () => Promise<boolean>,
  ): Promise<boolean> {
    return expireForRetentionFlow(this.host(), orgId, conversationId, cutoff, claimScan);
  }

  /** The authority subject a deletion locks: the tree's root and its device, read without locks. */
  private async deletionSubject(orgId: string, conversationId: string): Promise<DeletionSubject> {
    return readDeletionSubject(this.host(), orgId, conversationId);
  }

  // the publish happens after the commit, in the caller; the tree stop after it is owed here
  @Transactional()
  private async markDeleted(
    orgId: string,
    conversationId: string,
    accountId: string,
    locked: DeletionSubject,
    expiry?: DeletionExpiry,
    erasedAt?: Date,
  ): Promise<boolean> {
    return markDeletedTx(this.host(), orgId, conversationId, accountId, locked, expiry, erasedAt);
  }

  /** Reads a conversation for its owner while its agent or target remains available. */
  async get(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
  ): Promise<ConversationView> {
    return getConversation(this.host(), orgId, conversationId, viewerAccountId);
  }

  /** {@link get} for owner mutations; refuses sub-agent conversations (`conversation.read_only`). */
  async owned(orgId: string, conversationId: string, accountId: string): Promise<ConversationView> {
    return ownedConversation(this.host(), orgId, conversationId, accountId);
  }

  async getWithOwner(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
    interactive = false,
    relay?: SidebarOptions["relay"],
  ): Promise<ConversationView & { owner: PersonRef | null }> {
    const view = await this.ownerSnapshot(orgId, conversationId, viewerAccountId, interactive);
    // Check stale connection leases only after leaving the owner snapshot.
    if (interactive && view.external?.extension === "local-agents") {
      await attachLocalDetail(this.host(), view, viewerAccountId, relay);
    }
    return view;
  }

  @Transactional({ accessMode: "read only" })
  private async ownerSnapshot(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
    interactive: boolean,
  ) {
    return getWithOwnerTx(this.host(), orgId, conversationId, viewerAccountId, interactive);
  }

  /** {@link owned} for Capybara-run changes; refuses external conversations. */
  async writable(
    orgId: string,
    conversationId: string,
    accountId: string,
  ): Promise<ConversationView> {
    return writableConversation(this.host(), orgId, conversationId, accountId);
  }

  /** The stream's visibility check ({@link ConversationAccess.isAccessible}). */
  isAccessible(orgId: string, conversationId: string, viewerAccountId: string): Promise<boolean> {
    return this.access.isAccessible(orgId, conversationId, viewerAccountId);
  }

  /**
   * My conversations, most recently updated first: the chat conversations whose agent is in this
   * org, not deleted and visible to me, and the external ones whose extension serves
   * `conversation-target@1` in the org now (local agents spec Part 2). `after` is the previous
   * page's last conversation id, or a frozen (id, timestamp) for location pages. A cursor that no
   * longer exists gives an empty page. Each row carries its agent (one batch read for the page;
   * null for an external conversation). `agentId` keeps one agent's, `target` one target's. With
   * `total`, also counts every conversation matching the same filters (the cursor aside) in the
   * same statement.
   */
  async listMine(orgId: string, accountId: string, opts: ListMineOptions): Promise<HistoryPage> {
    return listMineConversations(this.host(), orgId, accountId, opts);
  }

  /** Lists the caller's conversations grouped by working location. */
  async listGroups(orgId: string, accountId: string, opts: GroupOptions): Promise<GroupsPage> {
    return listConversationGroups(this.host(), orgId, accountId, opts);
  }

  /** Lists the sub-agents of a conversation, newest first. */
  async listSubagents(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
    opts: { after?: string; limit: number },
  ): Promise<{ subagents: SubagentView[]; next: string | null }> {
    return listConversationSubagents(this.host(), orgId, conversationId, viewerAccountId, opts);
  }

  /** Returns the agent tree of a root conversation. */
  async agentTree(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
  ): Promise<{ root: AgentTreeNode }> {
    return readConversationAgentTree(this.host(), orgId, conversationId, viewerAccountId);
  }

  /** Sums token usage across a conversation and all of its sub-agents. */
  async usage(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
  ): Promise<UsageTotals> {
    return readConversationUsage(this.host(), orgId, conversationId, viewerAccountId);
  }

  /** Resolves the root conversation whose sandbox `conversationId` works in. */
  async sandboxConversationOf(orgId: string, conversationId: string): Promise<string> {
    return readSandboxConversationOf(this.host(), orgId, conversationId);
  }

  /** The `people` sidecar of an events response: every account the events name (read time). */
  eventPeople(events: readonly ConversationEvent[]): Promise<Record<string, PersonRef>> {
    return peopleOfEvents(this.db.db, events);
  }

  /** The person behind an account id; null when the account is gone. */
  async person(accountId: string): Promise<PersonRef | null> {
    return readPerson(this.host(), accountId);
  }

  /** Reads events after `afterSeq` after checking visibility via {@link get}. */
  async listEvents(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
    afterSeq: number,
    limit: number,
  ): Promise<ConversationEvent[]> {
    return listConversationEvents(
      this.host(),
      orgId,
      conversationId,
      viewerAccountId,
      afterSeq,
      limit,
    );
  }

  /** Reads a turn-aligned page of events before `beforeSeq` after checking visibility. */
  async listEventsBefore(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
    beforeSeq: number | null,
    limit: number,
  ): Promise<{ events: ConversationEvent[]; turnsBefore: number }> {
    return listConversationEventsBefore(
      this.host(),
      orgId,
      conversationId,
      viewerAccountId,
      beforeSeq,
      limit,
    );
  }

  @Transactional({ accessMode: "read only" })
  async listEventsWithPeople(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
    page: { before: number | null; limit: number } | { after: number; limit: number },
  ): Promise<{
    events: ConversationEvent[];
    turnsBefore?: number;
    people: Record<string, PersonRef>;
  }> {
    return listEventsWithPeopleTx(this.host(), orgId, conversationId, viewerAccountId, page);
  }

  /** Appends a user message (idempotent on `clientMessageId`) and starts or notifies its run. */
  async postUserMessage(
    orgId: string,
    conversationId: string,
    accountId: string,
    input: UserMessageInput,
    /** The request's signal: the project file check on the device stops when the client hangs up. */
    signal?: AbortSignal,
  ): Promise<ConversationEvent> {
    return postUserMessageFlow(this.host(), orgId, conversationId, accountId, input, signal);
  }

  // its own transaction: the caller notifies and publishes after the commit
  @Transactional({ propagation: "requires_new" })
  private async postIn(
    orgId: string,
    conversationId: string,
    accountId: string,
    input: UserMessageInput,
    next: Selection | null,
    extra: ResolvedExtra,
    invoked: RenderedInvocation | undefined,
    expectedSelection: Selection | undefined,
  ): Promise<
    { event: ConversationEvent; skipped: ReplySkips; toSeq: number } | { selection: Selection }
  > {
    return postInTx(
      this.host(),
      orgId,
      conversationId,
      accountId,
      input,
      next,
      extra,
      invoked,
      expectedSelection,
    );
  }

  /** Checks a queued message's model / effort pick by the direct send's rules. */
  async checkPick(
    orgId: string,
    conv: ConversationView,
    accountId: string,
    pick: Pick<UserMessageInput, "model" | "effort">,
  ): Promise<void> {
    return checkPickFlow(this.host(), orgId, conv, accountId, pick);
  }

  /** Skips pending questions and network asks closed by `accountId`'s message in-transaction. */
  @Transactional({ propagation: "mandatory" })
  async skipWaitsIn(
    conversationId: string,
    accountId: string,
    messageSeq: number,
  ): Promise<{ skipped: ReplySkips; toSeq: number | null }> {
    return skipWaitsInTx(this.host(), conversationId, accountId, messageSeq);
  }

  /** Announces skipped questions and network asks after commit. */
  async announceSkipped(skipped: ReplySkips): Promise<void> {
    return announceSkippedFlow(this.host(), skipped);
  }

  @Transactional({ propagation: "mandatory" })
  private async writeMessage(
    orgId: string,
    conversationId: string,
    accountId: string,
    input: UserMessageInput,
    next: Selection | null,
    extra: ResolvedExtra,
    blocks: LogContentBlock[],
    invoked: RenderedInvocation | undefined,
    internal: InternalMessageOptions = {},
  ): Promise<{
    events: ConversationEvent[];
    skipped: ReplySkips;
    skippedToSeq: number | null;
  }> {
    return writeMessageTx(
      this.host(),
      orgId,
      conversationId,
      accountId,
      input,
      next,
      extra,
      blocks,
      invoked,
      internal,
    );
  }

  /** Renders a queued message's skill invocation now, by the direct send's rules. */
  async prepareQueuedSkill(
    orgId: string,
    conv: ConversationView,
    accountId: string,
    input: Pick<UserMessageInput, "skill" | "text">,
  ): Promise<RenderedInvocation | undefined> {
    return prepareQueuedSkillFlow(this.host(), orgId, conv, accountId, input);
  }

  /** Resolves what a message's tokens reference before it is written. */
  async resolveExtra(
    orgId: string,
    accountId: string,
    input: Pick<UserMessageInput, "text" | "tokens" | "files" | "skill">,
    target?: ProjectFilesTarget,
    /** Where the agent's tools are resolved; required when the tokens name connectors or resources. */
    agentContext?: MessageAgentContext,
  ): Promise<ResolvedExtra> {
    return resolveExtraFlow(this.host(), orgId, accountId, input, target, agentContext);
  }

  /** One referenced conversation's block and metadata, or why it cannot be referenced. */
  private async readConversationRef(
    orgId: string,
    accountId: string,
    id: string,
  ): Promise<{ text: string; meta: ConversationRefMeta } | "unavailable" | "empty"> {
    return readSingleConversationRef(this.host(), orgId, accountId, id);
  }

  /** Attaches the sender's library files inside the message's (or queue item's) transaction. */
  @Transactional({ propagation: "mandatory" })
  async bindIn(
    orgId: string,
    conversationId: string,
    accountId: string,
    files: readonly string[],
    /** Each file's label (composer inline tokens spec §3.2); a file not in it: its name. */
    labels?: ReadonlyMap<string, string>,
  ): Promise<LogContentBlock[]> {
    return bindFilesInTx(this.host(), orgId, conversationId, accountId, files, labels);
  }

  /** Aborts the conversation's active run and stops its sub-agent tree. */
  async abort(orgId: string, conversationId: string, accountId: string): Promise<string> {
    return abortConversation(this.host(), orgId, conversationId, accountId);
  }

  /** Starts a manual compaction run for the caller's own chat conversation. */
  async compact(orgId: string, conversationId: string, accountId: string): Promise<string> {
    return compactConversation(this.host(), orgId, conversationId, accountId);
  }

  @Transactional()
  private async holdTree(conversationId: string): Promise<void> {
    return holdTreeTx(this.host(), conversationId);
  }
}
