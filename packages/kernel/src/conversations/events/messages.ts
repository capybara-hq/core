import { z } from "zod";
import { DisabledSkillRef, DisabledToolRef, ModelRef } from "../../agents/definition.js";
import { ORG_ROLES } from "../../orgs/roles.js";
import {
  ContentBlockSchema,
  count,
  EFFORT_ENUM,
  ev,
  RUN_CONTEXT_LOCALES,
  STOP_REASONS,
  seqNo,
} from "./common.js";

/** `user_message.sender` (run context spec §3.2). */
export const MessageSenderSchema = z.object({
  name: z.string().min(1).max(80),
  /** Absent = no membership. */
  role: z.enum(ORG_ROLES).optional(),
  /** An IM sender served as the org's anonymous guest; `name` is the IM profile name. */
  anonymous: z.literal(true).optional(),
});

/** `user_message.schedule` (scheduled tasks spec §6): the `ScheduleMarker` shape. */
export const ScheduleMarkerSchema = z.object({
  taskId: z.string(),
  taskRunId: z.string(),
  scheduledFor: z.string(),
  trial: z.boolean(),
  taskName: z.string(),
  localTime: z.string(),
});

/**
 * `user_message.automationEvent` (collaboration spec §4.6): the `AutomationEventMarker` shape, the
 * events an event automation's message reports (at least one; coalesced events in order; at most
 * the first 5 and the latest 15, `omittedEvents` counting the ones between, absent when none).
 */
export const AutomationEventMarkerSchema = z.object({
  automationId: z.string(),
  automationRunId: z.string(),
  automationName: z.string(),
  source: z.string(),
  events: z
    .array(
      z.object({
        id: z.string(),
        type: z.string(),
        subject: z.object({
          kind: z.string(),
          id: z.string(),
          title: z.string(),
          url: z.string().optional(),
        }),
        summary: z.string(),
      }),
    )
    .min(1),
  omittedEvents: z.number().int().positive().optional(),
});

export const userMessageEvent = ev(
  "user_message",
  z.object({
    content: z.array(ContentBlockSchema),
    /**
     * Attachment metadata for `@` resource references: the body of attachment i is `content[i + 1]`
     * (`content[0]` is the user's input text). The UI displays attachments as items rather than body
     * text. Absent in earlier events. `appId` / `appName` are the connector's id and name (field
     * names stay unchanged after renaming "app" to "connector", D17 / C27: log determinism).
     */
    attachments: z
      .array(
        z.object({ appId: z.string(), appName: z.string(), uri: z.string(), name: z.string() }),
      )
      .optional(),
    /**
     * The referenced project files (composer menus §5), paths relative to the conversation's
     * project root: the text block of file i is `content[1 + attachments.length + i]`, before
     * the uploaded files' blocks. Normalized and deduplicated, so possibly shorter than the
     * body's list. Absent: none.
     */
    projectFiles: z.array(z.object({ path: z.string() })).optional(),
    /**
     * The referenced conversations (@ conversations spec §2): the quoted block of reference i is
     * `content[1 + attachments.length + projectFiles.length + i]`, before the uploaded files'
     * blocks. `title` is the title at send time (null: untitled), `source` what the block was
     * built from, `upToSeq` the highest seq read. Deduplicated. Absent: none.
     */
    conversationRefs: z
      .array(
        z.object({
          id: z.string(),
          title: z.string().nullable(),
          source: z.enum(["summary", "excerpt"]),
          upToSeq: z.number().int().nonnegative(),
        }),
      )
      .optional(),
    /**
     * The connectors the message names (composer inline tokens spec §3.5), in block order:
     * `toolCount` the agent's offered tools of it at send time, `loadedTools` its offered tool
     * keys when it has at most 20 (empty with more), loaded from this message on by steps that
     * run with tool search (inert in a step without it). The mention block's last sentence is
     * the send-time tool search snapshot. Each has a mention block after the referenced
     * conversations' blocks. Absent: none.
     */
    connectorMentions: z
      .array(
        z.object({
          connectorId: z.string(),
          slug: z.string(),
          name: z.string(),
          toolCount: z.number().int().nonnegative(),
          loadedTools: z.array(z.string()),
        }),
      )
      .optional(),
    /**
     * Where each inline token's placeholder stands (composer inline tokens spec §3.5): UTF-16
     * offsets into `content[0]`, or into `skill.arguments` for an invocation, its label and what
     * it names. Display only: request building never reads it. Absent: no tokens.
     */
    inline: z
      .array(
        z.object({
          kind: z.enum(["connector", "resource", "file", "projectFile", "conversation"]),
          start: z.number().int().nonnegative(),
          end: z.number().int().nonnegative(),
          label: z.string(),
          ref: z.union([
            z.object({ connectorId: z.string(), uri: z.string() }),
            z.object({ connectorId: z.string() }),
            z.object({ fileId: z.string() }),
            z.object({ path: z.string() }),
            z.object({ id: z.string() }),
          ]),
        }),
      )
      .optional(),
    authorAccountId: z.string(),
    /**
     * Who wrote the message, at send time (run context spec §3.2): display name and org role
     * only (never email or ids). Absent on a sub-agent's task or `SendMessage` message. Model-visible only through the sender line, written when the sender changes
     * (`senderLines`, runtime/context/run-context.ts).
     */
    sender: MessageSenderSchema.optional(),
    /**
     * The sender's time zone (IANA) and language at send time (run context spec §3.4): an IM
     * platform's values, the account setting, the browser's, the person's latest web language,
     * the org defaults (`readMessageContext`). Not model-visible: the next run's `run_context`
     * is derived from them.
     */
    timeZone: z.string().min(1).max(64).optional(),
    locale: z.enum(RUN_CONTEXT_LOCALES).optional(),
    clientMessageId: z.string().optional(),
    /**
     * A retry after a failed run (UI refresh B): the seq of the message it repeats. Display only
     * (the page folds it into the failed divider); the model sees the message itself.
     */
    retryOf: seqNo.optional(),
    /**
     * A skill invocation: which skill version was rendered into `content[0]`, with the
     * arguments (trimmed). Not model-visible (the rendered text is). `name` is the skill's bare
     * name, `plugin` its catalog item; `agentType` is set for `mode: "fork"`.
     * - A person's (`/name args`, phase D spec §4.3): the arguments as typed; the web renders
     *   the chip and the arguments from it.
     * - `template: true`: written by the kernel at a template sub-agent's dispatch, after its
     *   task, for each of the template's skills (`runtime/subagents/template-skills.ts`;
     *   `mode: "inline"`, no arguments, `authorAccountId` the person whose run dispatched it);
     *   nobody typed it: the web shows it with the task, never as a person's message.
     */
    skill: z
      .object({
        id: z.string(),
        version: z.number().int(),
        source: z.string(),
        name: z.string(),
        plugin: z.string().optional(),
        arguments: z.string(),
        mode: z.enum(["inline", "fork"]),
        agentType: z.string().optional(),
        template: z.literal(true).optional(),
      })
      .optional(),
    /**
     * The kernel's notice, written at a template sub-agent's dispatch in place of a template
     * skill's invocation, that the skill (`name`) could not be read
     * (`runtime/subagents/template-skills.ts`). Display only (the model sees the text): nobody
     * typed it, so the web shows it with the task and eval case titles skip it, as a `template`
     * invocation. It carries no `skill` record: nothing was rendered from a version.
     */
    templateSkillNotice: z.object({ name: z.string() }).optional(),
    /**
     * A scheduled task's message (scheduled tasks spec §6, §12): which task and tick posted it.
     * Not model-visible as such: request building renders only `taskName` and `localTime`, fixed
     * here at write time, as the header `[Scheduled task "<name>", run for <local time>]`
     * (`scheduleHeader`). The run this message triggers is unattended
     * (`runs.automation_run_id`).
     */
    schedule: ScheduleMarkerSchema.optional(),
    /**
     * An event automation's message (collaboration spec §4.6): which automation and run posted
     * it and the events it reports. Request building renders it, from these fields fixed at
     * write time, as a block before the automation's prompt (`automationEventBlock`); the ids
     * are not model-visible. The run this message triggers is unattended
     * (`runs.automation_run_id`) and records its last event (`runs.trigger_event_id`).
     */
    automationEvent: AutomationEventMarkerSchema.optional(),
    /**
     * Set on a sub-agent's task message (phase C, spec §6.3): which parent call dispatched it.
     * Not model-visible; the web renders the message as the task block.
     */
    dispatch: z
      .object({
        parentConversationId: z.string(),
        parentRunId: z.string(),
        callId: z.string(),
        /**
         * `message`: sent by the parent agent with `SendMessage` (agent map spec §5.1); absent or
         * `task`: the task of a dispatch or follow-up.
         */
        kind: z.enum(["task", "message"]).optional(),
        /**
         * A follow-up (`resume`, final review I1): the frozen and the current version's
         * turned-off tools and skills together (`narrowFollowUp`); the child's run uses these
         * instead of the frozen ones. Absent on a first dispatch.
         */
        narrowed: z
          .object({
            disabledTools: z.array(DisabledToolRef),
            disabledSkills: z.array(DisabledSkillRef),
          })
          .optional(),
      })
      .optional(),
  }),
);

/**
 * The person switched the conversation's model or effort (UI refresh B), written just before the
 * message that carried the switch; or the kernel fell back to the agent's model because the
 * switched-to one no longer resolves (`reason: "unavailable"`, `byAccountId: null`, written by
 * that run before its `run_started`). Applies from the next run that starts (`selectionAt`). Not
 * model-visible itself: its effect is recorded per request in `model_call` (model and params).
 */
export const modelSwitchedEvent = ev(
  "model_switched",
  z.object({
    /** null = back to the agent's model. */
    model: ModelRef.nullable(),
    /** null = the agent's saved effort or the model's default. */
    effort: z.enum(EFFORT_ENUM).nullable(),
    /** null = the kernel (fallback). */
    byAccountId: z.string().nullable(),
    reason: z.enum(["user", "unavailable"]),
  }),
);

export const runStartedEvent = ev(
  "run_started",
  z.object({
    agentVersion: z.number().int().positive(),
    model: ModelRef,
    triggerAccountId: z.string(),
    /**
     * What started the run (display only): absent or `message` = a person's message (or a
     * sub-agent's task), `background_task` = a finished background task woke the conversation
     * (spec 2026-11-05-background-bash-design §3), `subagent` = a sub-agent's delivery woke it
     * (agent map spec §5.3), `schedule` = a scheduled task's message (scheduled tasks spec §6),
     * `compact` = a manual compaction run (context compaction spec §4.7): no message, no model
     * step, only the summary and its usage, `automation_event` = an event automation's message
     * (collaboration spec §4.6).
     */
    trigger: z
      .enum(["message", "background_task", "subagent", "schedule", "compact", "automation_event"])
      .optional(),
    /**
     * A wake run's boundary: the seq of the finish or delivery that woke it (full-run replay
     * seeds from it).
     */
    triggerSeq: seqNo.optional(),
    /**
     * Which compact run this is (idle compaction spec §5.1); display only: absent = manual,
     * never model-visible.
     */
    compactOrigin: z.enum(["manual", "idle"]).optional(),
  }),
);

export const assistantMessageEvent = ev(
  "assistant_message",
  z.object({
    step: count,
    content: z.array(ContentBlockSchema),
    stopReason: z.enum([...STOP_REASONS, "aborted"]),
  }),
);
