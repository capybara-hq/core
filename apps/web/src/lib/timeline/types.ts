import type {
  ComposerSegment,
  ImageRatio,
  SubagentRowData,
  SubagentWaitKind,
  ToolRowData,
} from "@capybara-hq/design";
import type {
  ApprovalPolicy,
  BackgroundTaskStatus,
  CommandAsk,
  ConversationEvent,
  ExternalNoticeCode,
  ExternalRequestCloseReason,
  ExternalRequestOption,
  ExternalReview,
  ExternalTurnFailureCode,
  HandoffTarget,
  InputForm,
  LocalSendResult,
  MessageAttachment,
  MessageToken,
  ModelRef,
  ReviewRecord,
  SiteApprovalSummary,
  ToolInfo,
  ToolResultImage,
} from "../conversations";
import type { OrgRole } from "../members";
import type { BudgetFailure } from "../model-budgets";
import type { PersonRef } from "../people";
import type { DraftTool } from "../run-drafts";

export type ApprovalDecision = Extract<ConversationEvent, { type: "approval_decided" }>["payload"];
export type QuestionOutcome = Extract<ConversationEvent, { type: "question_answered" }>["payload"];

/** A file uploaded with a user message (an image / document / file reference block). */
export interface MessageFile {
  attachmentId: string;
  kind: "image" | "document" | "file";
  mediaType: string;
  name: string;
  /** Bytes, when the block carries it (display metadata for the chip; never sent to the model). */
  size?: number;
}

/** A file the agent delivered (`artifact_created`). */
export interface FileRef {
  id: string;
  name: string;
  contentType: string;
  size: number;
  callId: string;
  sourcePath: string;
}

/** A sub-agent row plus the `agent` call it came from. */
export interface TimelineSubagent {
  row: SubagentRowData;
  callId: string;
  input: unknown;
}

/**
 * What the page knows besides the log: the latest `subagent_progress` per sub-agent and the
 * sub-agents list (`GET .../subagents`), whose status shows a waiting or queued child.
 */
export interface SubagentLive {
  progress?: Readonly<Record<string, { toolCalls: number; lastToolKey?: string }>>;
  views?: ReadonlyMap<
    string,
    {
      status: string;
      /** The latest run's start: a run after the log's last finish (a wake) reopens the row. */
      startedAt?: string;
      pendingApprovalIds: string[];
      pendingQuestionIds: string[];
      watchedQuestionIds?: string[];
    }
  >;
  /**
   * Who a waiting call waits for, as its row words it (e.g. waiting for a person to approve): a
   * name or a role, or undefined when it is the viewer (or unknown). Absent = every wait reads
   * as waiting for the viewer.
   */
  whoWaits?: (w: Waiter) => string | undefined;
  /**
   * The name of an agent of the tree (a parent message's sender, a nested agent's wait), when
   * known (the agent tree).
   */
  agentName?: (conversationId: string) => string | undefined;
  /**
   * An agent's own status per the agent tree, when known: a nested agent's wait holds its
   * root-level row waiting only while the tree does not say it went on.
   */
  agentStatus?: (conversationId: string) => string | undefined;
  /**
   * The background tasks list (`GET .../background-tasks`) by task id, when read: settles a launch
   * whose start was not confirmed (a reconciling row) once the kernel confirmed it (`running`
   * without `starting`) or ended it, before or without its finish in the log.
   */
  backgroundTasks?: ReadonlyMap<string, BackgroundTaskLive>;
  /**
   * A connector's icon URL (the kernel's `GET .../connectors/:id/icon`): a user bubble's connector
   * and resource tokens lead with it, falling back to the initial when the image fails (a deleted
   * connector, one without an icon). Absent: the initial alone.
   */
  connectorIcon?: (connectorId: string) => string;
}

/** What the timeline reads of a background task from the list. */
export interface BackgroundTaskLive {
  status: BackgroundTaskStatus;
  /** The start was sent but not confirmed yet (the kernel reconciles it). */
  starting?: boolean;
  exitCode: number | null;
  lostReason: string | null;
}

/** How a sub-agent's run ended, as its delivery row words it. */
export type DeliveryStatus = "completed" | "limit" | "failed" | "aborted";

/** Who has to act on a wait: a member (an approval's assignee, a run's starter) or a role. */
export type Waiter = { kind: "account"; accountId: string } | { kind: "role"; role: OrgRole };

/** A tool row plus what the container needs to act on it. */
export interface TimelineTool {
  /** Decided before result cards and actions leave the rail. Other known kinds keep their live renderer. */
  preview?: "command" | "manual";
  row: ToolRowData;
  callId: string;
  toolKey: string;
  input: unknown;
  /** The archive of a cut output (`ReadToolOutput`), or null. */
  outputId: string | null;
  /** A read's line range; the thread shows it as the row's extra through i18n (m10). */
  lines?: { from: number; to: number };
  /** The command review's decision on the call (auto mode spec §5.4), when it was reviewed. */
  review?: ReviewRecord;
  /**
   * A command ask on the call: what it asks, from its facts, which the thread words in the page
   * language as the row's extra (the kernel's review reason is model-facing English).
   */
  ask?: CommandAskRow;
  /**
   * A background `Bash` call (`run_in_background: true`): the thread labels it "In background"
   * through i18n, as the row's `extra` (it replaces any other extra, e.g. an extension's display
   * summary; a line range still wins), and links its task (`#bg-<taskId>`, the row's `link`) once
   * the result named it.
   */
  background?: { taskId: string | null };
  /** The images stored for the call (`tool_result.media`): the thread shows them on the row. */
  images?: ToolResultImage[];
  /**
   * The model step that made the call: a `tools` entry runs on across steps, and a process block
   * draws each step's calls (one, or a parallel burst) as one rail step.
   */
  step?: StepRef;
}

/**
 * What a command ask on a tool row asks (the `chat.askRow.*` copy and its values): built from the
 * ask's facts (the directories and hosts it proposes, how long a directory lasts, an escalation,
 * the rule), never from the kernel's English review reason.
 */
export type CommandAskRow =
  | { key: "escalation" }
  | { key: "read"; path: string }
  | { key: "write" | "writeConversation"; path: string }
  | { key: "hosts"; hosts: string }
  | { key: "writeAndHosts" | "writeConversationAndHosts"; path: string; hosts: string }
  | { key: "rule"; rule: string }
  | { key: "reviewModel" };

export interface ApprovalItem {
  approvalId: string;
  callId: string;
  toolKey: string;
  input: unknown;
  expiresAt: string;
  policy?: ApprovalPolicy;
  /** Who may decide it (absent when the event names neither an account nor a role). */
  approver?: Waiter;
  /**
   * A network ask (network ask spec §6.5): the device-layer hosts asked for; `class: "private"`:
   * private addresses a device with an owner asks about (the ask's own class).
   */
  network?: { hosts: string[]; class?: "private" };
  /** A loopback port ask (browser loopback port grants spec §5.2): the service, port and kind. */
  loopback?: { service: string; port: number; database: boolean };
  site?: SiteApprovalSummary;
  /** A command review ask (auto mode spec §5.4): what is held and why. */
  command?: CommandAsk;
  /** A secure input request: what the values are for and the field paths (never a value). */
  secureInput?: { target: { zh: string; en: string }; fields: string[] };
  decided: ApprovalDecision | null;
  decidedAt: string | null;
}

/**
 * A local agent's request to the person (`external_request`), with the answer once it came
 * (`external_request_answered`) or the reason the agent closed it without one
 * (`external_request_closed`): one button per option while neither.
 */
export interface ExternalRequestItem {
  seq?: number;
  localApproval?: boolean;
  delivery?: "allow_declined" | "allow_expired" | "answer_uncertain";
  review?: ExternalReview;
  readOnly?: true;
  requestId: string;
  title: string;
  detail?: string;
  options: ExternalRequestOption[];
  /** The option the person chose; null while the request waits. */
  answered: { optionId: string; byAccountId: string } | null;
  /** Why the local agent closed the request without an answer; null unless it did. */
  closed: ExternalRequestCloseReason | null;
}

export interface QuestionItem {
  questionId: string;
  callId: string;
  form: InputForm;
  expiresAt: string;
  /** A plugin tool's `InputRequired.open`: the panel the question names (the card's action). */
  open?: { plugin: string; contribution: string; item?: string };
  /** A watched wait (the agent waits for a condition): drawn as a wait card. */
  watch?: true;
  /** `byPerson`: the answerer as a question read names them (a sub-agent's wait), when known. */
  answered: (QuestionOutcome & { byPerson?: PersonRef | null }) | null;
}

export interface ConnectItem {
  callId: string;
  connectorId: string;
  connectorName: string;
  reconnect?: true;
  /** A new event gets a new dismissal identity even when a tool reuses a call id. */
  requestId: string;
}

export type DividerData =
  | { divider: "compacted"; summary: string; savedTokens: number | null; idle?: true }
  /** A manual compaction found nothing to summarize (`compaction_skipped`). */
  | { divider: "compact-skipped" }
  /** A manual compaction failed: its `compaction_failed` reason, or its run's failure. */
  | {
      divider: "compact-failed";
      reason: string;
      budgetError?: { code: string; budget?: BudgetFailure };
    }
  /** A manual compact run was stopped. */
  | { divider: "compact-stopped" }
  | { divider: "fallback"; from: ModelRef | null; to: ModelRef | null }
  /** A person switched the conversation's model or effort (`model_switched`, reason `user`). */
  | { divider: "switched"; model: ModelRef | null; effort: string | null };

/** A run's tokens: every `usage` of the run (its step calls and compaction). */
export interface RunTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** input + cacheRead + cacheWrite + output. */
  total: number;
}

/** A limit a finished run stopped at (`run_finished.reason` other than `completed`). */
export type RunLimit = "max_steps" | "max_duration" | "budget" | "max_output";

/** How a run ended (its run row, spec §6.16.23). */
export type RunEnd =
  | {
      status: "ok";
      /**
       * The run ended at a limit, not because the agent was done (`run_finished.reason`): the
       * step or time limit, the token budget, or the output token limit (issue #951).
       */
      limit?: RunLimit;
    }
  | { status: "stopped"; byAccountId: string | null; unhandled?: true }
  | {
      status: "failed";
      failureCode?: ExternalTurnFailureCode;
      /** Bound by the conversation, never read from a vendor event. */
      localAgent?: string;
      budget?: BudgetFailure;
      code: string;
      /** The kernel's raw message (English; the row keeps it behind raw-error disclosure). */
      message: string;
      /** A `model.request` denial (`run.hook_denied`): the extension and its reason. */
      hook: { plugin: string | null; reason: string | null } | null;
      /** The last user message before the failure (what Retry repeats), or null. */
      retry: RetryMessage | null;
      /** A later message retried it. */
      retried: boolean;
    };

/** A run that ended, from the log alone (`run_started`, `model_call`, `usage`, the terminal). */
export type RunData = {
  /** Target runs have no kernel trajectory or model configuration links. */
  origin?: "target";
  runId: string | null;
  /** The run's last model call, else the model it started with; null when the log has neither. */
  model: ModelRef | null;
  /** A manual compact run (`run_started.trigger: "compact"`): its row names itself. */
  compact?: boolean;
  /**
   * The run's working time: from `run_started` to the terminal event without its waits for a
   * person (an approval or a question, until answered), the same derivation as the Turns row's
   * elapsed time (`runStats`), so the two agree; null without a start.
   */
  durationMs: number | null;
  /** Null when the run reported no usage. */
  tokens: RunTokens | null;
  /** When it ended. */
  at: string;
} & RunEnd;

export type FailedRun = Extract<TimelineEntry, { kind: "run"; status: "failed" }>;

/**
 * What Retry repeats: the text (an invocation's arguments) with one U+FFFC per token, the tokens,
 * the uploaded files and the skill invoked.
 */
export interface RetryMessage {
  seq: number;
  text: string;
  /** The uploads (the attachment cards); a file token is in `tokens`. */
  files: MessageFile[];
  /** The inline tokens, as the send body names them (composer inline tokens §3.1). Absent: none. */
  tokens?: MessageToken[];
  /** A skill invocation: the name to invoke again (`<plugin>:<name>` for a plugin's skill). */
  skill?: string;
}

/**
 * The model step an entry came from (its run and step), the same for a streaming draft and the
 * step once it lands in the log: `groupProcess` keys a process block by it, so the block keeps its
 * key while its first step goes from draft to log.
 */
export interface StepRef {
  runId: string;
  step: number;
}

export type TimelineEntry =
  | {
      kind: "user";
      localSend?: {
        messageId: string;
        status: "waiting" | "stopping" | "sending" | LocalSendResult;
      };
      key: string;
      seq: number;
      /** What the person typed (an invocation's arguments). */
      text: string;
      /**
       * The message as text runs and inline tokens (composer inline tokens spec §3.5), drawn in
       * place of `text`. Absent: a message without tokens.
       */
      segments?: ComposerSegment[];
      files: MessageFile[];
      attachments: MessageAttachment[];
      /**
       * Referenced project files (composer menus §5), paths relative to the project root: chips on
       * the bubble, their English blocks never part of `text`. Absent: none.
       */
      projectFiles?: string[];
      /**
       * Referenced conversations (@ conversations spec §3): link chips on the bubble, their quoted
       * blocks never part of `text`. Absent: none.
       */
      conversationRefs?: { id: string; title: string | null }[];
      /** A skill invocation (phase D): the chip ("/fix-issue") and how it runs. */
      skill?: { label: string; mode: "inline" | "fork" };
      /** An inline invocation's rendered text, sent in the person's name (`content[0]`). */
      instructions?: string;
      /** The person who wrote it (a person's message; absent for an agent's dispatch). */
      authorAccountId?: string;
      /** A plain message a later fork's run took in: answered after that sub-agent ("/review"). */
      waitsFor?: string;
      /**
       * Sent while a run is going and not taken in yet (spec D4: pending): the entry stands after
       * the streaming drafts, at the bottom, until a model call takes it in or the run ends.
       */
      pending?: true;
      /** Only a later recorded request proves inclusion, independently of row placement. */
      interjection?: "uncovered" | "included";
      /**
       * Sent by another agent, not a person: a parent's `SendMessage` in a sub-agent's log (agent
       * map spec §9.4), its conversation id and name when known.
       */
      sender?: { id: string; name?: string };
    }
  | {
      /** The report of the sub-agent that ran a person's fork invocation (phase D). */
      kind: "skill-report";
      key: string;
      text: string;
    }
  | {
      kind: "prose";
      key: string;
      text: string;
      streaming: boolean;
      step?: StepRef;
      /**
       * Narration, not an answer (process blocks spec §1.1): the step's content also has a
       * `tool_call` block (a draft: a streamed call in {@link TimelineDraft.tools}). `groupProcess`
       * folds it into the run's process block.
       */
      narration: boolean;
      /** Original event sequence for a committed, nonblank answer only. */
      responseSeq?: number;
      /**
       * Epoch ms the answer was logged (`assistant_message` / `external_message`): the reply
       * actions' time (spec §6.16.4). Absent for a streaming draft, which has no actions.
       */
      at?: number;
    }
  | {
      kind: "thinking";
      key: string;
      text: string;
      seconds: number | null;
      live: boolean;
      /** The model that thought (decides whether thinking shows), or null. */
      model: ModelRef | null;
      step?: StepRef;
    }
  /** `step`: the step of the group's first call. */
  | { kind: "tools"; key: string; rows: TimelineTool[]; step?: StepRef }
  | { kind: "subagents"; key: string; rows: TimelineSubagent[]; step?: StepRef }
  | {
      /**
       * A sub-agent waits for a person: its approval, question or connection, in the root (at any
       * depth, agent map spec §7).
       */
      kind: "subagent-wait";
      key: string;
      subagent: { id: string; name: string };
      /** Not a child of this conversation but deeper (its record is opened in the agent map). */
      deep?: true;
      wait: SubagentWaitKind;
      approvalId?: string;
      questionId?: string;
      /** Who may decide the sub-agent's approval (absent when the event names nobody). */
      approver?: Waiter;
      toolKey: string;
      expiresAt?: string;
      /** The child's question is a watched wait. */
      watch?: true;
      /**
       * The wait is over: a later wait of the same sub-agent replaced it, or its row no longer
       * waits. Only approvals and questions settle this way. A connection is a transcript link.
       */
      ended?: true;
    }
  | {
      kind: "task";
      key: string;
      seq: number;
      text: string;
      /**
       * The template's skills the kernel wrote after the task (`skill.template`, or
       * `templateSkillNotice` for one it could not read): each skill's chip ("/alpha-notes") and
       * its rendered instructions (`content[0]`, the notice for an unreadable one).
       */
      skills?: { label: string; instructions: string }[];
    }
  | {
      /** A sub-agent's delivery to its parent (`subagent_delivery`, agent map spec §4.5). */
      kind: "delivery";
      key: string;
      subagentId: string;
      /** The sub-agent's task description. */
      name: string;
      /**
       * `report-finished`: a report directly followed by its run's completion, with nothing drawn
       * between them, merged into one line (its text the report).
       */
      delivery: "report" | "note" | "finished" | "report-finished";
      /** `finished` only. */
      status?: DeliveryStatus;
      /** The report, the note, or a finish's final reply or error ("" when it handed back). */
      text: string;
    }
  | { kind: "approval"; key: string; item: ApprovalItem }
  | { kind: "question"; key: string; item: QuestionItem }
  | { kind: "connect"; key: string; item: ConnectItem }
  /** A local agent's request (an external conversation): its options as buttons. */
  | { kind: "external-request"; key: string; item: ExternalRequestItem }
  | { kind: "external-notice"; key: string; code: ExternalNoticeCode | "allow_pending" }
  | { kind: "external-notice"; key: string; code: "local_send"; outcome: LocalSendResult }
  | {
      kind: "card";
      key: string;
      plugin: string;
      view: string;
      callId: string;
      cardKey?: string;
      /**
       * Where the card stands (process blocks spec §5): `output` after the block (a log without
       * a placement reads as `output`), `pinned` under the block head (latest only), `process` in
       * the rail under its call.
       */
      placement: "output" | "pinned" | "process";
      /**
       * A pinned card's state as the tool recorded it (its view's badge, "3/5"): the finished
       * process head shows it without reading the view.
       */
      badge?: string;
      /** A pinned card's Markdown (`ToolResult.card.text`); the rail's sections read a task list in it. */
      text?: string;
    }
  | {
      /**
       * Network hosts a command was refused that no card can lift (`network_blocked`, layers
       * `org` and `address`), under the group that holds the command.
       */
      kind: "network-facts";
      key: string;
      callId: string;
      hosts: { host: string; layer: "org" | "address" }[];
    }
  | {
      /**
       * A `gh auth login --web` device-code prompt (`device_code`, auto mode spec §6): the URL to
       * open and the one-time code, under the group that holds the command.
       */
      kind: "device-code";
      /** TaskOutput only reads a prompt. The background command owns its lifetime. */
      taskId?: string;
      taskEnded?: true;
      key: string;
      callId: string;
      url: string;
      code: string;
    }
  | {
      /**
       * A `Platform` operation's link card (`tool_result.view` kind `handoff`, platform web parity
       * spec §6): the title in the viewer's language and the one button's target, under the group
       * that holds the call.
       */
      kind: "handoff";
      key: string;
      callId: string;
      title: string;
      target: HandoffTarget;
    }
  | {
      /**
       * A `Platform` operation's result the run's person reads once (`tool_result.view` kind
       * `reveal`), by call, under the group that holds the call. `starterAccountId` is the run's
       * person when the log names them.
       */
      kind: "reveal";
      key: string;
      callId: string;
      runId: string;
      reveal: "initial_password" | "invitation_link";
      starterAccountId?: string;
    }
  | {
      /** A group's files: inline images (and generating placeholders) in call order, then the rest. */
      kind: "files";
      key: string;
      images: ImageSlot[];
      others: FileRef[];
    }
  | ({ kind: "divider"; key: string } & DividerData)
  | {
      /** A background task ended (`background_task_finished`): a one-line notice that opens it. */
      kind: "background";
      key: string;
      taskId: string;
      description: string;
      status: Exclude<BackgroundTaskStatus, "running"> | "end_unknown";
      exitCode: number | null;
    }
  | ({ kind: "run"; key: string } & RunData);

/**
 * One inline image place: a delivered image, or a placeholder for an image a running
 * `GenerateImage` call has not produced yet (`index` 0-based within the call, `count` requested).
 */
export type ImageSlot =
  | { kind: "image"; file: FileRef; ratio: ImageRatio | null }
  | {
      kind: "generating";
      key: string;
      callId: string;
      ratio: ImageRatio | null;
      index: number;
      count: number;
    };

/** A streaming draft (`event: delta`), not in the log yet. */
export interface TimelineDraft {
  runId: string;
  step: number;
  text: string;
  thinking: string;
  /**
   * The step's streamed tool calls (display only; rows are built from them by the timeline). A
   * step with one already started a tool call: its text is narration (process blocks spec §1.1),
   * so it moves into the process block before the step lands in the log.
   */
  tools: readonly DraftTool[];
}

/** The timeline of the log alone, plus what `withDrafts` needs to add the drafts. */
export interface EventTimeline {
  entries: TimelineEntry[];
  /** The model of a run's step (the thinking row of a draft names it). */
  modelOf(runId: string | null, step: number): ModelRef | null;
  /** The tool info and locale the log's rows were built with (a draft's streaming rows use them). */
  info: ReadonlyMap<string, ToolInfo>;
  locale: "zh" | "en";
}
