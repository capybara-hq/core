import type {
  ExternalNoticeCode,
  ExternalRequestCloseReason,
  ExternalRequestOption,
  ExternalReview,
  ExternalTurnFailureCode,
} from "../external-event-types";
import type { OrgRole } from "../members";
import type { BudgetFailure } from "../model-budgets";
import type { PermissionProfile } from "../permissions";
import type {
  Approver,
  ContentBlock,
  ConversationRefMeta,
  ConversationUsage,
  FormAnswer,
  InlineEntry,
  InputForm,
  MessageAttachment,
  ModelRef,
  ProjectRootPayload,
  SkillInvocationRecord,
  StopReason,
  SubagentEndStatus,
} from "./content";
import type {
  ApprovalPolicy,
  CommandAsk,
  NetworkBlockedLayer,
  ReviewRecord,
  SiteApprovalSummary,
  ToolDisplay,
  ToolResultImage,
  ToolView,
} from "./tools";
import type { BackgroundTaskStatus } from "./views";

/**
 * Conversation event log shapes matching kernel `packages/kernel/src/conversations/events.ts`
 * (browser view: timestamps are JSON strings; web never imports kernel code).
 */

export type LocalSendResult =
  | "cancelled"
  | "expired"
  | "archived"
  | "signed_out"
  | "unavailable"
  | "uncertain";

type EventBody =
  | {
      type: "user_message";
      payload: {
        content: ContentBlock[];
        /** Attachments referenced via `@` resources: attachment `i`'s body is `content[i + 1]`. */
        attachments?: MessageAttachment[];
        /**
         * Referenced project files (composer menus §5), relative to the conversation's project
         * root: file i's text block is `content[1 + attachments.length + i]`.
         */
        projectFiles?: { path: string }[];
        /**
         * Referenced conversations (@ conversations spec §2): reference i's quoted text block is
         * `content[1 + attachments.length + projectFiles.length + i]`.
         */
        conversationRefs?: ConversationRefMeta[];
        /**
         * Where each inline token's placeholder stands (composer inline tokens spec §3.5): the
         * bubble draws the tokens from it. Absent: no tokens.
         */
        inline?: InlineEntry[];
        authorAccountId: string;
        /**
         * Who wrote it, at send time (model-facing data; the page names authors from the live
         * account and shows no per-message senders).
         */
        sender?: { name: string; role?: OrgRole; anonymous?: true };
        /** The sender's time zone and language at send time (the next run's context). */
        timeZone?: string;
        locale?: "zh" | "en";
        clientMessageId?: string;
        /** A retry after a failed run: the seq of the message it repeats (display only). */
        retryOf?: number;
        /**
         * A message to a sub-agent from its parent agent (phase C, agent map spec §5.1): the
         * dispatch's task (`kind` absent or `task`), or a `SendMessage` (`message`).
         */
        dispatch?: {
          parentConversationId: string;
          parentRunId: string;
          callId: string;
          kind?: "task" | "message";
        };
        /**
         * A person's skill invocation (phase D): `content[0]` is the rendered skill, this is what
         * they typed (the chip and the arguments). `template`: a template sub-agent's skill the
         * kernel wrote after the task (part of the task, not a person's message).
         */
        skill?: SkillInvocationRecord;
        /**
         * The kernel's notice, in place of a template skill's invocation, that the skill could not
         * be read at dispatch: part of the task, not a person's message.
         */
        templateSkillNotice?: { name: string };
      };
    }
  | {
      /** The person switched model / effort, or the kernel fell back to the agent's model. */
      type: "model_switched";
      payload: {
        model: ModelRef | null;
        effort: string | null;
        byAccountId: string | null;
        reason: "user" | "unavailable";
      };
    }
  | {
      /**
       * A root conversation's permission profile was set (revision 0: the first message's choice)
       * or changed. A recorded fact only: it is not an owner's live view of the profile.
       */
      type: "permission_profile_changed";
      payload: {
        oldProfile: PermissionProfile;
        newProfile: PermissionProfile;
        actorAccountId: string | null;
        reason?: "user" | "authority-changed" | "org-profile-ceiling" | "platform-profile-ceiling";
        deviceId: string | null;
        scopeRevision: string | null;
        revision: number;
      };
    }
  | {
      type: "run_started";
      payload: {
        agentVersion: number;
        model: ModelRef;
        triggerAccountId?: string;
        /** `compact`: a manual compact run, which runs no model step (display only). */
        trigger?:
          | "message"
          | "background_task"
          | "subagent"
          | "schedule"
          | "compact"
          | "automation_event";
        /** A compact run started by the idle job (`idle`); absent = a manual compaction. */
        compactOrigin?: "manual" | "idle";
      };
    }
  | {
      type: "model_call";
      payload: {
        step: number;
        provider: string;
        model: string;
        /** The user messages the request took in and the tools it offered by key. */
        request: { absorbedUpToSeq: number; tools: { key: string }[] };
      };
    }
  | {
      type: "assistant_message";
      payload: { step: number; content: ContentBlock[]; stopReason: StopReason };
    }
  | {
      type: "loop_check";
      payload:
        | {
            phase: "dispatch";
            step: number;
            provider: string;
            model: string;
            system: string;
            summary: string;
            maxOutputTokens: number;
            params: Record<string, unknown>;
          }
        | {
            phase: "result";
            step: number;
            outcome:
              | "stuck"
              | "progress"
              | "invalid"
              | "failed"
              | "denied"
              | "unavailable"
              | "unknown";
          };
    }
  | {
      type: "usage";
      payload: {
        step: number;
        provider: string;
        model: string;
        /** Uncached input tokens; total input = `inputTokens + cacheReadTokens + cacheWriteTokens`. */
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        /**
         * Set when the usage is not the step's call: `compaction`, `title`, `web_fetch` (a
         * `WebFetch` extraction call, with that call's `callId`) or `review` (the command-review
         * classifier, also with the reviewed call's `callId`), `image` (a `GenerateImage` call),
         * `vision` (an image read by the vision purpose model, with that call's `callId`) or
         * `suggestion` (a prompt suggestion after a completed run).
         */
        purpose?:
          | "compaction"
          | "title"
          | "web_fetch"
          | "review"
          | "image"
          | "vision"
          | "loop_check"
          | "suggestion";
        /** A chunked compaction call's 1-based chunk and the calls the compaction attempted. */
        chunk?: number;
        chunks?: number;
        callId?: string;
      };
    }
  | { type: "reminder"; payload: { step: number; text: string } }
  /** The model's tool set changed since its previous request (model-facing; the UI shows nothing). */
  | { type: "tools_changed"; payload: { step: number; added: string[]; removed: string[] } }
  /**
   * Who the agent is and the facts of the day, written at run start (model-facing; the UI shows
   * nothing).
   */
  | {
      type: "run_context";
      payload: {
        agent?: { name: string; description?: string };
        org?: { name: string };
        date?: string;
        timeZone?: string;
        locale?: "zh" | "en";
        dispatchedBy?: { agent: string; person: string };
      };
    }
  | {
      type: "tool_call_started";
      payload: { step: number; callId: string; toolKey: string; specHash: string };
    }
  | {
      type: "tool_result";
      payload: {
        step: number;
        callId: string;
        toolKey: string;
        content: string;
        isError: boolean;
        outputId?: string;
        contentTypes?: string[];
        loadedTools?: string[];
        /** One-line explanation from the tool (zh and en; display only, excluded from model context). */
        display?: ToolDisplay;
        /** Structured view of a builtin's result (display only). */
        view?: ToolView;
        /**
         * An inline card under the call (an `inline` ui contribution of the tool's extension).
         * `placement` is absent for `output` (the default); `text` is a pinned card's Markdown
         * for channels and `badge` its state ("3/5", its view's badge) for the process head
         * (process blocks spec §5).
         */
        card?: {
          plugin: string;
          view: string;
          key?: string;
          placement?: "pinned" | "process";
          text?: string;
          badge?: string;
        };
        /** The command review's decision on the call (auto mode spec §5.4; display only). */
        review?: ReviewRecord;
        /**
         * The images stored for the call (Read's copy, or the image blocks of any tool's result):
         * shown to the agent; the row shows them as thumbnails (tool result images design §4).
         */
        media?: ToolResultImage[];
      };
    }
  | {
      type: "connection_required";
      payload: { step: number; callId: string; appId: string; appName: string; reconnect?: true };
    }
  | {
      type: "approval_requested";
      payload: {
        step: number;
        callId: string;
        approvalId: string;
        toolKey: string;
        expiresAt: string;
        /** Which rule asked a tool approval (display only; absent on the other asks). */
        policy?: ApprovalPolicy;
        /** A network ask: the device-layer hosts asked for (display only). */
        /** `class: "private"`: a private address a device with an owner refused. */
        network?: { hosts: string[]; class?: "private" };
        /** A loopback port ask: the service, the port and whether it is a database port. */
        loopback?: { service: string; port: number; database: boolean };
        site?: SiteApprovalSummary;
        /** A command review ask: what is held and why (display only). */
        command?: CommandAsk;
        /** A secure input request: what the values are for and the field paths (never a value). */
        secureInput?: { target: { zh: string; en: string }; fields: string[] };
      } & Approver;
    }
  /**
   * An approval addressed to the conversation's person that the profile decided without asking
   * (Auto, or the review model under Approve for me). Display and audit only.
   */
  | {
      type: "tool_ask_decided";
      payload: {
        step: number;
        callId: string;
        toolKey: string;
        specHash: string;
        bindingHash: string;
        outcome: "allow" | "deny";
        decisionSource: "review-model" | "full-access";
        reason: string;
        profileRevision: number;
        fileSha256?: string;
      };
    }
  | {
      type: "approval_decided";
      payload: {
        approvalId: string;
        callId: string;
        /**
         * `skipped`: a network ask the person answered with a message instead. `superseded`: a
         * permission change (`reason` `user` / `authority-changed`, at root `revision`) replaced
         * the pending ask; nobody decided it.
         */
        decision: "approved" | "denied" | "expired" | "cancelled" | "skipped" | "superseded";
        /** The root permission revision that superseded the ask. */
        revision?: number;
        scope?: "once" | "session" | "always";
        byAccountId: string | null;
        /** The reason given with a denial. */
        reason?: string;
      };
    }
  /**
   * A still-pending approval changed without a decision (a network ask's device change that did
   * not take effect: its `detail.attempt`): the card reads the approval again. Display only.
   */
  | { type: "approval_updated"; payload: { approvalId: string; callId: string } }
  /**
   * A command on a device was refused network hosts (display only, never model-visible): each
   * host with the layer that refused it. Device-layer hosts are asked about in an approval; the
   * org and address layers are facts under the command's row.
   */
  | {
      type: "network_blocked";
      payload: {
        step: number;
        callId: string;
        hosts: { host: string; port: number; layer: NetworkBlockedLayer }[];
      };
    }
  /**
   * A `gh auth login --web` device-code prompt a command printed (auto mode spec §6, P-D13):
   * display only, never model-visible. The thread draws its card under the command's group.
   */
  | {
      type: "device_code";
      payload: { step: number; callId: string; url: string; code: string };
    }
  | {
      type: "question_asked";
      payload: {
        loopConfirmation?: true;
        step: number;
        callId: string;
        questionId: string;
        form: InputForm;
        expiresAt: string;
        /**
         * A plugin tool's `InputRequired.open`: a `conversation.panel` of that extension the page
         * opens when the question arrives (display only).
         */
        open?: { plugin: string; contribution: string; item?: string };
        /** A watched wait (the agent waits for a condition): drawn as a wait card. */
        watch?: true;
      };
    }
  | {
      type: "question_answered";
      payload: {
        questionId: string;
        callId: string;
        answer: FormAnswer | null;
        byAccountId: string | null;
        /**
         * `skipped`: the run's starter sent a message instead of answering; `woken`: a watched
         * wait its watcher ended.
         */
        outcome: "answered" | "skipped" | "expired" | "cancelled" | "woken";
        /** `skipped` only: the seq of the `user_message` that skipped it (lower than this event's). */
        skippedBySeq?: number;
      };
    }
  | {
      /** File delivered by the agent via `Deliver` (artifact): bytes live in object storage, fetched via the artifacts download endpoint. */
      type: "artifact_created";
      payload: {
        artifactId: string;
        name: string;
        contentType: string;
        size: number;
        sourcePath: string;
        callId: string;
      };
    }
  | {
      /** Snapshot of the active skills catalog (written at run start only when the catalog changed; not shown in UI). */
      type: "skills_catalog";
      payload: {
        skills: {
          id: string;
          name: string;
          description: string;
          version: number;
          source: string;
        }[];
      };
    }
  /**
   * The paths the sandbox tools use in the conversation's device (written on its first
   * sandbox call and whenever they change; model-facing, the UI shows nothing).
   */
  | {
      type: "device_paths";
      payload: { roots: { workspace: string; skills: string; tmp: string } };
    }
  /** A bound conversation's project as a run start read it (project root §4.4). */
  | { type: "project_root"; payload: ProjectRootPayload }
  /** A background `Bash` task ended (background Bash spec §2): the thread's one-line notice. */
  | {
      type: "background_task_finished";
      payload: {
        taskId: string;
        description: string;
        status: Exclude<BackgroundTaskStatus, "running">;
        exitCode: number | null;
        elapsedMs: number;
        /** The output's last lines (at most 20 lines, 4000 characters). */
        lastLines: string;
        outputPath: string;
        reported: boolean;
        lostReason?: string;
        stoppedBy?: "person" | "deletion" | "subagent_end";
      };
    }
  | {
      type: "compaction_summary";
      payload: {
        coversUpToSeq: number;
        text: string;
        /** What compaction saved (estimated transcript minus summary). */
        savedTokens: number;
      };
    }
  | { type: "compaction_failed"; payload: { attempt: number; reason: string } }
  | {
      /**
       * A manual compaction found nothing to summarize: nothing precedes the kept tail (maintainer
       * decision 2026-11-28). `too_few_turns` is an earlier plan's reason. Display only.
       */
      type: "compaction_skipped";
      payload: {
        reason: "nothing_to_summarize" | "too_few_turns";
        keepRecentTurns?: number;
        turns: number;
        step: number;
      };
    }
  | {
      type: "media_excluded";
      payload: { attachmentIds: string[]; reason: "provider_rejected" };
    }
  | { type: "run_finished"; payload: { reason: string; consumedUpToSeq: number } }
  | {
      type: "run_failed";
      payload: {
        error: { code: string; message: string; budget?: BudgetFailure };
      };
    }
  /**
   * Model context and review records the timeline does not draw (kernel `events.ts`); only a
   * loopback port grant's `permission_reviewed` marks its call's row.
   */
  | {
      type: "permission_context" | "permission_reviewed" | "plugin_context";
      payload: Record<string, unknown>;
    }
  /** A plugin policy hook denied a model request or a tool call (the timeline names the plugin). */
  | {
      type: "hook_denied";
      payload: {
        mount: "model.request" | "tool.preExecute";
        plugin: string;
        reason: string;
        cause: "deny" | "hook_error" | "timeout" | "release_queue_full";
        step: number;
        attempt?: number;
        callId?: string;
      };
    }
  | { type: "run_aborted"; payload: { byAccountId: string | null; reason: string } }
  /**
   * A sub-agent conversation's first event (phase C): who dispatched it, its roster type, where its
   * definition came from (an org agent: `source: "agent"`, `id` its agent id) and the frozen
   * (narrowed) definition.
   */
  | {
      type: "subagent_started";
      payload: {
        parent: { conversationId: string; runId: string; callId: string; step: number };
        agentType: string;
        template: {
          source: "general" | "inline" | "plugin" | "agent";
          id?: string;
          version?: number;
          plugin?: string;
        };
        definition: { name: string; [key: string]: unknown };
        maxSteps: number;
        warnings?: string[];
      };
    }
  /** Parent log: the `agent` call `callId` started (or resumed) the sub-agent `subagentId`. */
  | {
      type: "subagent_dispatched";
      payload: {
        step: number;
        callId: string;
        subagentId: string;
        childRunId: string;
        agentType: string;
        description: string;
        resumed: boolean;
        model: ModelRef;
        tierFallback?: boolean;
        /** Phase D: the person's fork invocation this dispatch runs (`callId` `skill-<seq>`). */
        invokedSeq?: number;
      };
    }
  /**
   * Root log: a sub-agent of the tree, at any depth, waits for a person (its approval, question or
   * connection). `path`: the child conversation ids from the root's child down to `subagentId`
   * (absent in logs written before nesting, where it was the parent's own child).
   */
  | {
      type: "subagent_waiting";
      payload: {
        subagentId: string;
        childRunId: string;
        path?: string[];
        kind: "approval" | "input" | "connect";
        approvalId?: string;
        questionId?: string;
        toolKey: string;
        expiresAt?: string;
        /** The child's question is a watched wait. */
        watch?: true;
      } & Approver;
    }
  /**
   * Parent log (agent map spec §4.5): a sub-agent's report (`SubagentHandback`), its note
   * (`SendMessage` to the parent) or its run's end; model-visible.
   */
  | {
      type: "subagent_delivery";
      payload: {
        subagentId: string;
        childRunId: string;
        description: string;
        kind: "report" | "note" | "finished";
        text: string;
        /** `finished` only. */
        status?: SubagentEndStatus;
        /** `finished` only: a report was handed back before (no text then). */
        handedBack?: boolean;
        errorCode?: string;
        abortedBy?: "user" | "parent";
        triggerAccountId: string;
      };
    }
  /** Parent log: a sub-agent's run ended. */
  | {
      type: "subagent_finished";
      payload: {
        subagentId: string;
        childRunId: string;
        callId: string;
        status: SubagentEndStatus;
        errorCode?: string;
        toolCalls: number;
        durationMs: number;
        usage: ConversationUsage;
      };
    }
  // External mirror. Only the kernel writes the person's messages and answers (local agents §2).
  | {
      type: "external_user_message";
      payload: {
        messageId: string;
        clientMessageId?: string;
        text: string;
        interrupt: boolean;
        deliverySeq: number;
      };
    }
  | {
      type: "external_notice";
      payload: { noticeId: string; code: ExternalNoticeCode; requestId?: string; pending?: true };
    }
  | { type: "external_send_result"; payload: { messageId: string; outcome: LocalSendResult } }
  | { type: "external_message"; payload: { messageId: string; role: "assistant"; text: string } }
  | {
      type: "external_activity";
      payload: {
        activityId: string;
        title: string;
        detail?: string;
        status: "running" | "done" | "failed";
      };
    }
  | {
      type: "external_request";
      payload: {
        treeId?: string;
        turnId?: string;
        requestId: string;
        purpose?: "question" | "approval";
        title: string;
        detail?: string;
        options: ExternalRequestOption[];
        localApproval?: boolean;
        review?: ExternalReview;
      };
    }
  | {
      type: "external_request_answered";
      payload: { requestId: string; optionId: string; byAccountId: string };
    }
  | {
      type: "external_request_closed";
      payload: { requestId: string; reason: ExternalRequestCloseReason };
    }
  | {
      type: "external_turn";
      payload: {
        state: "ended" | "failed";
        turnId?: string;
        treeId?: string;
        /** Context tokens reported at the end of a successful, bound turn. */
        contextWindow?: { used: number; total: number };
        code?: ExternalTurnFailureCode;
        diagnostic?: string;
        error?: string;
      };
    };

/** Phase D: the report of the sub-agent that ran a person's fork invocation (model-visible). */
type SkillForkResultBody = {
  type: "skill_fork_result";
  payload: { invokedSeq: number; subagentId?: string; childRunId?: string; text: string };
};

/** A conversation event written to the log. */
export type ConversationEvent = (EventBody | SkillForkResultBody) & {
  conversationId: string;
  seq: number;
  runId: string | null;
  createdAt: string;
};

/** Maximum events per page (kernel `limit` maximum). */
export const EVENTS_PAGE = 500;

/** How many events a page of history reads (the first paint's last page, each earlier page). */
export const HISTORY_PAGE = 200;

/**
 * Whether `events` (the cached window of a log) start at the log's beginning: seqs are allocated
 * from 1 without gaps, so the first event has seq 1 (an empty log has nothing before it either).
 */
export const fromStart = (events: readonly ConversationEvent[]): boolean =>
  events.length === 0 || (events[0] as ConversationEvent).seq === 1;
