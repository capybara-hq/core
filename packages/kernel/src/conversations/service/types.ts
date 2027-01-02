import type {
  CacheWriteByTtl,
  ConversationSource,
  ExternalConversationState,
  TriggerSubject,
} from "@capybara-hq/plugin-sdk";
import type { AgentLookup } from "../../agents/agent-lookup.js";
import type { AgentDefinition, ModelRef } from "../../agents/definition.js";
import type { AgentAvatarView } from "../../agents/profile.js";
import type { AutomationEventMarker, ScheduleMarker } from "../../automations/types.js";
import type { ConversationKind, ConversationSubject, TitleSource } from "../../db/kernel-schema.js";
import type { ConversationDevices } from "../../devices/conversation-devices.js";
import type { ConversationDevicePolicy } from "../../devices/conversation-policy.js";
import type { DeviceProjectFilesService } from "../../devices/device-project-files.service.js";
import type { DeviceProjectsService } from "../../devices/device-projects.service.js";
import { ApiError } from "../../errors.js";
import type { NamedIcon } from "../../extensions/plugin-icons.js";
import type { ExtensionPointDefaults } from "../../extensions/point-defaults.js";
import type { LibraryFilesService } from "../../files/library-files.service.js";
import type { PersonRef } from "../../identity/account-avatar.js";
import type { InboxItemsService } from "../../inbox/inbox-items.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import type { KernelEvents } from "../../infra/events/kernel-events.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { ProviderRegistry } from "../../runtime/providers.js";
import type { RunDeletion } from "../../runtime/run-deletion.js";
import type { PermissionCeilingWrites } from "../../sandbox/permission-ceiling-writes.js";
import type { ServiceNetworks } from "../../sandbox/service-networks.js";
import type { RenderedInvocation, SkillInvoker } from "../../skills/invoke.js";
import type { ApprovalRecord, ApprovalsService } from "../../tools/approvals.service.js";
import type { ConnectorContent } from "../../tools/connector-content.js";
import type { MentionableConnectorsService } from "../../tools/mentionable-connectors.js";
import type { QuestionRecord, QuestionsService } from "../../tools/questions.service.js";
import type { ConversationAccess } from "../access.js";
import type {
  ConversationTargetRef,
  PendingAction,
  SidebarOptions,
} from "../conversation-lists.js";
import type { ConversationLocations, LocationRef } from "../conversation-locations.js";
import type { EventLog } from "../event-log.js";
import type { ConversationEvent, LogContentBlock } from "../events.js";
import type { TargetIcons } from "../external/target-icons.js";
import type { ImSenderContext } from "../message-context.js";
import type { PermissionSelection } from "../permission-profiles.schemas.js";
import type { PermissionProfilesService } from "../permission-profiles.service.js";
import type { Selection } from "../selection.js";

/** Public conversation view returned by the HTTP routes and kernel services. */
export interface ConversationView {
  id: string;
  orgId: string;
  /** What kind of conversation it is: `external` is held with a conversation target (no agent). */
  kind: ConversationKind;
  entry: "bot" | "direct" | "target";
  /** Public Bot ID. Null for direct chats and external targets. */
  agentId: string | null;
  /**
   * The conversation target an external conversation is held with (local agents spec Part 2) and
   * the state the target last reported; null for every other kind.
   */
  external: ExternalConversationView | null;
  /**
   * Owner-only hint for a live local start review, separate from pendingActions.
   * The remaining lifetime is a positive integer up to 600000 ms. It grants no authority.
   */
  localSendResuming?: true;
  localStop?: "online" | "offline";
  localSendWaits?: { messageId: string; remainingMs: number | null }[];
  localStartReview?: { remainingMs: number };
  /** Interactive owner display only. The target's stored session state stays unchanged. */
  localTurn?: { state: "idle" | "failed" | "stopped" | "unknown" | "waiting" };
  /** The personal device has signed out or been deleted. History remains readable. */
  localReadOnly?: true;
  /** Direct history stays accessible when the deployment turns off direct chat. */
  directReadOnly?: true;
  accountId: string;
  title: string | null;
  /** Who wrote `title`: the title job, a rename, or nobody yet (UI refresh B). */
  titleSource: TitleSource | null;
  /** The model / effort the person switched to (UI refresh B); nulls = the agent's own. */
  selection: Selection;
  /** Highest event seq written to the conversation log. */
  lastSeq: number;
  createdAt: Date;
  updatedAt: Date;
  /** A sub-agent's parent conversation; null for any other conversation (sub-agents spec §14.3). */
  parentConversationId: string | null;
  /** A sub-agent's type as resolved at its first dispatch; null for any other conversation. */
  subagentType: string | null;
  /** When the owner archived it; null = not archived (hidden from the default lists). */
  archivedAt: Date | null;
  /**
   * The device it works in (environments spec §4.1 item 1); null while unbound (no sandbox
   * provider when it was created, an anonymous IM sender's, or created before devices). A
   * sub-agent's is null: it works in its root conversation's.
   */
  deviceId: string | null;
  /** Effective placement inherited from the root. */
  devicePolicy: ConversationDevicePolicy;
  /** The automation that created it (a `new`-mode task's run); null otherwise (spec §4). */
  automationId: string | null;
  /**
   * The event subject it serves (a `subject`-mode automation's conversation, collaboration spec
   * §4.5): the emitting extension and the subject; null for any other conversation.
   */
  subject: ConversationSubject | null;
  /**
   * The device project it is bound to (project root spec §4.3: chosen at creation, never
   * changed), as resolved then: its name and absolute path on the device; null in free mode (a
   * sub-agent's is null too: it works in its root conversation's).
   */
  project: { name: string; path: string } | null;
  /**
   * The latest `project_root` snapshot of its log (project root spec §4.7), however far back:
   * `loaded` with whether the project's `AGENTS.md` was found, or the reason the project is
   * `unavailable`; null when no run start has recorded one (a free conversation, a bound one before
   * its first run). Single-conversation responses compute it; the list queries carry null.
   */
  projectState: ProjectState | null;
  /**
   * What the latest run is doing: `running` (queued or running), `waiting` (an approval or a
   * question), else null. Only the list queries compute it; other responses carry null.
   */
  activity: "running" | "waiting" | null;
}

/** An external conversation's target and state ({@link ConversationView.external}). */
export interface ExternalConversationView {
  /** Recorded launch choices on an owned detail read. Missing values have no inferred default. */
  model?: string;
  effort?: string;
  icon: NamedIcon | null;
  modeRevision?: number;
  mode?: string;
  /** A revoked choice on an owned detail read. It confers no authority. */
  unconfirmedMode?: string;
  /** Previously active personal choice, for explicit confirmation after unarchiving only. */
  archivedMode?: string;
  extension: string;
  targetKey: string;
  label: string;
  state: ExternalConversationState;
}

/** The state a conversation's latest `project_root` event records ({@link ConversationView}). */
export type ProjectState =
  | { loaded: true; agentsMd: boolean }
  | { unavailable: "gone" | "outside_mode" | "unreadable" | "unsupported" | "removed" };

/**
 * An agent as the conversation lists carry it: its name and the avatar half of its profile, in the
 * agents API's shape (the web draws it without reading the agents list).
 */
export interface ConversationAgent {
  id: string;
  name: string;
  profile: { avatar: AgentAvatarView; updatedAt: string };
}

/** One row of `ConversationsService.listMine`: the conversation and its agent. */
export interface ConversationListRow extends ConversationView {
  /** Only on interactive owner lists. */
  unread?: boolean;
  pendingActions?: PendingAction[];
  /** Display only, on interactive location pages. Absence conveys no process state. */
  localProcess?:
    | { state: "stopped"; resume: "attempt" | "new_conversation" | "unknown" }
    | { state: "running" | "idle"; remainingMs: number };
  /** Null only when the agent stopped being visible between the page read and the agent read. */
  agent: ConversationAgent | null;
}

/** Token usage summed across conversation events. */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Classified writes only, sorted by TTL. Older events can contribute to the total alone. */
  cacheWriteByTtl?: CacheWriteByTtl[];
}

/**
 * One sub-agent of a conversation (sub-agents spec §14.3). `status`, `toolCalls`, `startedAt` and
 * `finishedAt` describe its latest run (the newest dispatch, a follow-up included); `description` is
 * that dispatch's; `usage` sums all of its runs; the pending ids are its open approvals and
 * questions.
 */
export interface SubagentView {
  /** The child conversation's id. */
  id: string;
  agentType: string;
  description: string;
  status: "queued" | "running" | "waiting" | "completed" | "failed" | "aborted";
  toolCalls: number;
  startedAt: string;
  finishedAt: string | null;
  usage: UsageTotals;
  pendingApprovalIds: string[];
  pendingQuestionIds: string[];
  /** The pending questions that are watched waits (`InputRequired.watch`): a subset of the above. */
  watchedQuestionIds: string[];
}

export const notFound = () => new ApiError("conversation.not_found", "Conversation not found");

/**
 * What a message skipped (reply-while-question spec §8.1, network ask-to-allow spec §6.7): its
 * author's pending questions and network asks, and the highest seq the network skips wrote per
 * conversation (a sub-agent's ask is in its own conversation).
 */
export interface ReplySkips {
  questions: QuestionRecord[];
  network: ApprovalRecord[];
  seqs: ReadonlyMap<string, number>;
}

export const NO_REPLY_SKIPS: ReplySkips = { questions: [], network: [], seqs: new Map() };

/** Run controls used by the conversations service: run delivery (`RunQueue`) and cross-replica aborts (`RunAbort`). */
export interface RunControl {
  /**
   * The direct `ensureRun` after a commit that owes the ensure-run backstop: a failure is logged,
   * never thrown (transactional outbox spec §6).
   */
  ensureRunAfterCommit(conversationId: string): Promise<void>;
  /**
   * Owes the ensure-run backstop in the caller's transaction (transactional outbox spec §6): `seq`
   * is the event it wrote (or the conversation's newest), `orgId` the conversation's.
   */
  oweEnsureRun(conversationId: string, seq: number | string, orgId: string): Promise<boolean>;
  /** After a root's queue was unpaused: the wakes it held for its tree (agent map spec §5.3). */
  wakeHeldTree(rootId: string): Promise<void>;
  /**
   * In the transaction that may release a root's hold: owes the ensure-run backstop of each
   * sub-agent {@link wakeHeldTree} wakes after the commit (transactional outbox spec §6).
   */
  oweHeldTreeIn(rootId: string): Promise<void>;
  /**
   * In a decision's transaction, after its decided rows: resumes the waiting run when it waits on
   * nothing else (lock order: conversations, decided rows, runs).
   */
  resumeIn(runId: string, waitId: string): Promise<unknown>;
  /** In a root's delete transaction: owes the stop of its sub-agent tree (`stop-tree`). */
  oweStopDeletedTree(
    conversationId: string,
    byAccountId: string | null,
    orgId: string,
  ): Promise<boolean>;
  /**
   * Marks an orphaned run (conversation lock idle, job gone, no worker listening for abort
   * broadcasts) directly as aborted and returns true; otherwise returns false.
   */
  abortIfOrphaned(conversationId: string, runId: string, byAccountId: string): Promise<boolean>;
  /** Ends a run still `queued` in PG before a worker started it (`RunQueue.abortQueued`): true. */
  abortQueued(conversationId: string, runId: string, byAccountId: string): Promise<boolean>;
  /**
   * Directly aborts a run waiting for a person: cancels the wait, writes `run_aborted`, deletes
   * the checkpoint, and returns true; returns false if the run is no longer waiting (e.g. just resumed).
   */
  abortWaiting(conversationId: string, runId: string, byAccountId: string): Promise<boolean>;
  /** Requests run abort (broadcast across all replicas). */
  requestAbort(runId: string, byAccountId: string): Promise<void>;
  /**
   * A manual compaction run (context compaction spec §4.7): the compact run already queued/running,
   * or a new one; `conversation.busy` while an ordinary run is active.
   */
  startCompaction(conversationId: string, accountId: string): Promise<string>;
  /**
   * Stops a sub-agent with its descendants (with `includeSelf: false` only the sub-agent
   * conversations below); the number of runs asked to stop (agent map spec §6).
   */
  stopTree(
    conversationId: string,
    byAccountId: string,
    opts?: { includeSelf?: boolean },
  ): Promise<number>;
}

/**
 * Resolved `@` resources and referenced project files: the blocks after the user text (the
 * resources' bodies, then one text block per project file) and their metadata. A message with
 * `tokens` (composer inline tokens spec §3) also gets its rendered text, where its placeholders
 * stand, its connector mentions and its file tokens.
 */
export interface ResolvedExtra {
  blocks: { type: "text"; text: string }[];
  /**
   * The text with each token marker replaced by its placeholder (a skill invocation's trimmed
   * arguments); absent: the message has no tokens and its text is used as typed.
   */
  text?: string;
  /** Where each placeholder stands in {@link text} (`payload.inline`, display only). */
  inline?: import("../inline-tokens.js").InlineEntry[];
  /** The connectors the message names (`payload.connectorMentions`), in block order. */
  connectorMentions?: ConnectorMention[];
  /** The library files the message's file tokens name, in text order, before the uploads. */
  fileTokenIds?: string[];
  /** The label of each file (file tokens and uploads), numbered across them (spec §3.2). */
  fileLabels?: Map<string, string>;
  /** The resources' metadata in the user_message (payload fields `appId` / `appName`, C27). */
  attachments: { appId: string; appName: string; uri: string; name: string }[];
  /** The referenced project files (normalized paths), in block order; absent: none. */
  projectFiles?: { path: string }[];
  /** The project root the project file blocks name (set with `projectFiles`). */
  projectRoot?: string;
  /**
   * The referenced conversations (@ conversations spec §2), in block order after the project
   * files' blocks; absent: none.
   */
  conversationRefs?: ConversationRefMeta[];
}

/** One connector a message names, as `payload.connectorMentions` records it (spec §3.5). */
export interface ConnectorMention {
  connectorId: string;
  slug: string;
  name: string;
  /** The agent's offered tools of it at send time. */
  toolCount: number;
  /**
   * Its offered tool keys when it offers at most 20 (else empty), loaded from this message on when
   * a step runs with tool search (inert without it).
   */
  loadedTools: string[];
}

/** Where the agent's tools are resolved for a message that names connectors or resources. */
export interface MessageAgentContext {
  agent: AgentDefinition;
  source: ConversationSource;
  /** The conversation the step's sandbox tools follow; absent for a conversation being created. */
  sandboxConversationId?: string | undefined;
  /** Restrict discovery before a new root is persisted. */
  noComputer?: boolean;
}

/** One referenced conversation as `payload.conversationRefs` names it. */
export interface ConversationRefMeta {
  id: string;
  /** The title at send time; null: untitled. */
  title: string | null;
  /** `summary`: built from its latest compaction summary; `excerpt`: from its last messages. */
  source: "summary" | "excerpt";
  /** The highest seq read from it. */
  upToSeq: number;
}

/** Where a message's project files are checked: the conversation's device and bound project. */
export interface ProjectFilesTarget {
  /** The conversation being written in (a reference to it is refused); absent: a new one. */
  conversationId?: string | undefined;
  deviceId: string | null;
  project: { name: string; path: string } | null | undefined;
  /** Stops the check on the device (the request's signal: the client hung up). */
  signal?: AbortSignal | undefined;
}

export const COLUMNS = [
  "id",
  "org_id",
  "agent_id",
  "account_id",
  "title",
  "title_source",
  "selection",
  "last_seq",
  "created_at",
  "updated_at",
  "parent_conversation_id",
  "subagent_type",
  "archived_at",
  "device_policy",
  "device_id",
  "automation_id",
  "subject",
  "project_name",
  "project_path",
  "kind",
  "external",
  "external_state",
] as const;

/** The longest conversation title (characters, after trimming). */
export const CONVERSATION_TITLE_MAX_CHARS = 120;

/**
 * How far back a `before` page of events reaches past its `limit` for the start of a turn (history
 * paging spec §2); a longer run starts mid-run.
 */
export const EVENTS_TURN_EXTEND = 2000;

/** A user message as posted (`POST …/messages`, or the first message of `POST /conversations`). */
export interface UserMessageInput {
  text: string;
  clientMessageId?: string;
  /**
   * Inline tokens (composer inline tokens spec §3.1), one U+FFFC in `text` each, in order:
   * connectors, connector resources, library files, project files and conversations.
   */
  tokens?: import("../inline-tokens.js").MessageToken[];
  files?: string[];
  /** Switch the conversation's model from the next run (the agent's own model = back to it). */
  model?: ModelRef;
  /** Switch the effort (one of the model's declared `effort` values). */
  effort?: string;
  /** A retry after a failed run: the seq of the repeated message (display only). */
  retryOf?: number;
  /**
   * Invoke this skill of the agent (phase D, `/name args`): `text` is the arguments, and the
   * rendered skill replaces it as `content[0]`.
   */
  skill?: { name: string };
  /** The browser's IANA time zone and UI language (run context spec §3.4); IM sends none. */
  timeZone?: string;
  locale?: "zh" | "en";
  /** An anonymous IM guest's IM profile name (run context spec §7); other senders: none. */
  senderName?: string;
  /**
   * An IM message: the time zone and language the platform gave for the sender (channel@1
   * `sender.timeZone` / `sender.locale`, checked and normalized by the inbound); they win over the
   * account setting and the person's web language (run context spec §3.4).
   */
  im?: ImSenderContext;
}

/**
 * Message options only kernel callers pass (an automation's fire, scheduled tasks spec §6), never
 * an HTTP body: the schedule marker or the event marker (collaboration spec §4.6) the
 * `user_message` carries, and a zone that beats every other source of the message's `timeZone`
 * (`readMessageContext`).
 */
export interface InternalMessageOptions {
  initialPermission?: PermissionSelection;
  /** The request's signal: the project file check on the device stops when the client hangs up. */
  signal?: AbortSignal;
  createRequestHash?: string;
  schedule?: ScheduleMarker;
  automationEvent?: AutomationEventMarker;
  timeZoneOverride?: string;
}

/** Options of a conversation created by a kernel caller (never an HTTP body). */
export interface NewConversationOptions {
  /**
   * Where it comes from (memory plugin spec §6.2), fixed at creation. Required: a channel or group
   * conversation that fell back to `web` would be offered what only the web and DMs may see.
   */
  source: ConversationSource;
  /**
   * The event subject a `subject`-mode automation's conversation serves (collaboration spec §4.5):
   * `subject` of the subject's trigger events and the emitting extension (`source`), fixed at
   * creation (`conversations.subject`).
   */
  subject?: TriggerSubject & { source: string };
}

/** `conversations.subject` as stored: the four fields, never the subject's link. */
export function storedSubject(s: (TriggerSubject & { source: string }) | undefined): string | null {
  return s === undefined
    ? null
    : JSON.stringify({ source: s.source, kind: s.kind, id: s.id, title: s.title });
}

export interface UsageRow {
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  cache_write_by_ttl: CacheWriteByTtl[] | null;
}

export interface DeletionSubject {
  orgId: string;
  rootConversationId: string;
  deviceId?: string;
}

export interface DeletionExpiry {
  cutoff: Date;
  days: number | null;
  admitted: boolean;
}

export interface CreateInConv {
  directModel?: ModelRef;
  devicePolicy: ConversationDevicePolicy;
  id: string;
  orgId: string;
  accountId: string;
  agentId: string;
  deviceId: string | null;
  /** The project name to bind (`bindingFor`); undefined: free mode. */
  project: string | undefined;
  locationRef: LocationRef | undefined;
  projectBinding: string | undefined;
}

export interface ListMineOptions extends SidebarOptions {
  entry?: ConversationView["entry"];
  locationKey?: string;
  facets?: boolean;
  after?: string;
  limit: number;
  agentId?: string;
  target?: ConversationTargetRef;
  deviceId?: string;
  archived?: boolean;
  q?: string;
  state?: "running" | "waiting";
  total?: boolean;
}

/**
 * Live facade view backed by `ConversationsService`, preserving NestJS `@Transactional`
 * boundaries and `vi.spyOn` / prototype test seams without circular imports.
 */
export interface ConversationsHost {
  readonly directChatEnabled: boolean;
  readonly permissions: Pick<
    PermissionProfilesService,
    "preflightInitial" | "initialize" | "lockInitial" | "defaultProfile"
  >;
  readonly db: KernelDb;
  readonly eventLog: EventLog;
  readonly orgLock: Pick<OrgLock, "lockAndAuthorize" | "precheck">;
  readonly agents: Pick<AgentLookup, "get" | "forConversation">;
  readonly access: Pick<ConversationAccess, "isAccessible">;
  readonly runs: RunControl;
  readonly providers: Pick<ProviderRegistry, "resolve" | "list">;
  readonly content: Pick<ConnectorContent, "readResources">;
  readonly libraryFiles: Pick<
    LibraryFilesService,
    "attachForMessage" | "labelsFor" | "checkMessageFileCount"
  >;
  readonly invoker: Pick<SkillInvoker, "prepare">;
  readonly deletion: Pick<RunDeletion, "stopTree">;
  readonly devices: Pick<ConversationDevices, "forNew">;
  readonly projects: Pick<DeviceProjectsService, "resolveForBinding">;
  readonly projectFiles: Pick<DeviceProjectFilesService, "statAll">;
  readonly questions: Pick<QuestionsService, "skipPendingIn">;
  readonly approvals: Pick<ApprovalsService, "skipNetworkIn">;
  readonly events: Pick<KernelEvents, "emit">;
  readonly txHost: TransactionHost;
  readonly ceilings: PermissionCeilingWrites;
  readonly grantNetworks: Pick<ServiceNetworks, "invalidate">;
  readonly outbox: Pick<OutboxService, "add">;
  readonly mentions: Pick<MentionableConnectorsService, "resolveForMessage">;
  readonly points: Pick<ExtensionPointDefaults, "serves" | "providersFor">;
  readonly inbox: Pick<InboxItemsService, "resolveKernelItems">;
  readonly locations: Pick<ConversationLocations, "scope" | "validatePick">;
  readonly targetIcons: Pick<TargetIcons, "resolve">;

  createIn(
    conv: CreateInConv,
    input: UserMessageInput & { clientMessageId: string },
    next: Selection | null,
    extra: ResolvedExtra,
    invoked: RenderedInvocation | undefined,
    internal: InternalMessageOptions & NewConversationOptions,
  ): Promise<ConversationEvent[] | undefined>;
  writeArchive(
    orgId: string,
    conversationId: string,
    accountId: string,
    archived: boolean,
    deviceId: string | null,
  ): Promise<ConversationView>;
  deletionSubject(orgId: string, conversationId: string): Promise<DeletionSubject>;
  markDeleted(
    orgId: string,
    conversationId: string,
    accountId: string,
    locked: DeletionSubject,
    expiry?: DeletionExpiry,
    erasedAt?: Date,
  ): Promise<boolean>;
  get(orgId: string, conversationId: string, viewerAccountId: string): Promise<ConversationView>;
  owned(orgId: string, conversationId: string, accountId: string): Promise<ConversationView>;
  writable(orgId: string, conversationId: string, accountId: string): Promise<ConversationView>;
  isAccessible(orgId: string, conversationId: string, viewerAccountId: string): Promise<boolean>;
  eventPeople(events: readonly ConversationEvent[]): Promise<Record<string, PersonRef>>;
  person(accountId: string): Promise<PersonRef | null>;
  listEvents(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
    afterSeq: number,
    limit: number,
  ): Promise<ConversationEvent[]>;
  listEventsBefore(
    orgId: string,
    conversationId: string,
    viewerAccountId: string,
    beforeSeq: number | null,
    limit: number,
  ): Promise<{ events: ConversationEvent[]; turnsBefore: number }>;
  postIn(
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
  >;
  planSwitch(
    orgId: string,
    agent: AgentDefinition,
    current: Selection,
    input: Pick<UserMessageInput, "model" | "effort">,
    direct?: boolean,
  ): Promise<Selection | null>;
  skipWaitsIn(
    conversationId: string,
    accountId: string,
    messageSeq: number,
  ): Promise<{ skipped: ReplySkips; toSeq: number | null }>;
  announceSkipped(skipped: ReplySkips): Promise<void>;
  writeMessage(
    orgId: string,
    conversationId: string,
    accountId: string,
    input: UserMessageInput,
    next: Selection | null,
    extra: ResolvedExtra,
    blocks: LogContentBlock[],
    invoked: RenderedInvocation | undefined,
    internal?: InternalMessageOptions,
  ): Promise<{
    events: ConversationEvent[];
    skipped: ReplySkips;
    skippedToSeq: number | null;
  }>;
  prepareSkill(
    orgId: string,
    accountId: string,
    agentId: string,
    where: {
      conversationId: string | undefined;
      deviceId: string | null;
      project?: { name: string; path: string };
    },
    agent: AgentDefinition,
    input: Pick<UserMessageInput, "skill" | "text">,
  ): Promise<RenderedInvocation | undefined>;
  resolveExtra(
    orgId: string,
    accountId: string,
    input: Pick<UserMessageInput, "text" | "tokens" | "files" | "skill">,
    target?: ProjectFilesTarget,
    agentContext?: MessageAgentContext,
  ): Promise<ResolvedExtra>;
  readConversationRef(
    orgId: string,
    accountId: string,
    id: string,
  ): Promise<{ text: string; meta: ConversationRefMeta } | "unavailable" | "empty">;
  bindIn(
    orgId: string,
    conversationId: string,
    accountId: string,
    files: readonly string[],
    labels?: ReadonlyMap<string, string>,
  ): Promise<LogContentBlock[]>;
  holdTree(conversationId: string): Promise<void>;
}
