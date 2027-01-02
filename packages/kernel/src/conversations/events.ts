import type { ContentBlock, Effort, ModelUsage, StopReason } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { AutomationEventMarker, ScheduleMarker } from "../automations/types.js";
import {
  TOOL_VIEW_DIFF_MAX_LINES,
  TOOL_VIEW_LINE_MAX_CHARS,
  TOOL_VIEW_PATH_MAX_CHARS,
} from "../tools/view.js";
import {
  type ContentBlockSchema,
  count,
  type EFFORT_ENUM,
  FileStateViewSchema,
  HANDOFF_PATH,
  HANDOFF_TITLE_MAX_CHARS,
  HANDOFF_URL_MAX_CHARS,
  type LogContentBlock,
  type ModelUsageShape,
  type STOP_REASONS,
} from "./events/common.js";
import {
  externalActivityEvent,
  externalMessageEvent,
  externalNoticeEvent,
  externalRequestAnsweredEvent,
  externalRequestClosedEvent,
  externalRequestEvent,
  externalSendResultEvent,
  externalTurnEvent,
  externalUserMessageEvent,
} from "./events/external.js";
import {
  type AutomationEventMarkerSchema,
  assistantMessageEvent,
  modelSwitchedEvent,
  runStartedEvent,
  type ScheduleMarkerSchema,
  userMessageEvent,
} from "./events/messages.js";
import {
  loopCheckEvent,
  modelCallEvent,
  pluginContextEvent,
  projectRootEvent,
  reminderEvent,
  runContextEvent,
  toolsChangedEvent,
  usageEvent,
} from "./events/model-and-context.js";
import {
  devicePathsEvent,
  permissionContextEvent,
  permissionProfileChangedEvent,
  permissionReviewedEvent,
  toolAskDecidedEvent,
} from "./events/permission-review.js";
import {
  backgroundTaskFinishedEvent,
  compactionFailedEvent,
  compactionSkippedEvent,
  compactionSummaryEvent,
  runAbortedEvent,
  runFailedEvent,
  runFinishedEvent,
  skillForkResultEvent,
  subagentDeliveryEvent,
  subagentDispatchedEvent,
  subagentFinishedEvent,
  subagentStartedEvent,
  subagentWaitingEvent,
} from "./events/subagents-and-lifecycle.js";
import {
  approvalDecidedEvent,
  approvalRequestedEvent,
  approvalUpdatedEvent,
  artifactCreatedEvent,
  connectionRequiredEvent,
  createToolResultEvent,
  deviceCodeEvent,
  hookDeniedEvent,
  mediaExcludedEvent,
  networkBlockedEvent,
  questionAnsweredEvent,
  questionAskedEvent,
  skillsCatalogEvent,
  toolCallStartedEvent,
} from "./events/tools-and-approvals.js";

export {
  ContentBlockSchema,
  HANDOFF_TITLE_MAX_CHARS,
  HANDOFF_URL_MAX_CHARS,
  isValidArtifactName,
  type LogContentBlock,
  MEDIA_EXCLUDED_MAX_IDS,
  RUN_CONTEXT_LOCALES,
  refFileId,
  SECURE_INPUT_MAX_FIELDS,
  SECURE_INPUT_TARGET_MAX_CHARS,
  SKILLS_CATALOG_MAX,
  SubagentFinishStatusSchema,
} from "./events/common.js";
export {
  AutomationEventMarkerSchema,
  MessageSenderSchema,
  ScheduleMarkerSchema,
} from "./events/messages.js";
export {
  PLUGIN_CONTEXT_MAX_BYTES,
  PluginContextSchema,
  RunContextSchema,
} from "./events/model-and-context.js";
export {
  ACTOR_DEVICE_ACCESS_REASON,
  ACTOR_NOT_DEVICE_OWNER_REASON,
  type ManagedDevicePathsV1,
  ManagedDevicePathsV1Schema,
  type PermissionContextMetaV1,
  PermissionContextMetaV1Schema,
  type PermissionContextSandbox,
  PermissionContextSandboxSchema,
  type PermissionContextV2,
  PermissionContextV2Schema,
  permissionCodePointCompare,
} from "./events/permission-context.js";
export {
  APPROVAL_DENY_REASON_MAX_CHARS,
  COMMAND_ASK_MAX_CHARS,
  COMMAND_ASK_TEXT_MAX_CHARS,
  type CommandAsk,
  CommandAskSchema,
  GIT_ASK_MAX_REFS,
  GIT_REF_MAX_CHARS,
  GIT_REPO_MAX_CHARS,
  NETWORK_ASK_MAX_HOSTS,
  NETWORK_HOST_MAX_CHARS,
  PermissionCallBindingSchema,
  PermissionEscalationSchema,
  PermissionExpansionSchema,
  type ReviewRecord,
  ReviewRecordSchema,
} from "./events/permission-review.js";

/**
 * Structured view of a builtin tool's result (UI refresh B, spec §5.5 / §5.9): display only, like
 * `display`. `command`: `Bash` (the model's `description`, the exit code, null when the
 * command was stopped, and whether it timed out; a non-zero exit is information, not a failure:
 * the web shows "Failed" only for a timeout or a stopped command, as `isError` does);
 * `edit`: `Edit` / `Write` (a capped line diff); `read`: `Read` (the line range shown);
 * `guard`: `Edit` / `Write` refused by the read-before-write check (`not_read`: the file was never
 * read in the conversation, `modified`: it changed since). The result stays `isError: true` for
 * the model; the web shows the refusal as a neutral outcome, not a failure.
 * `not_loaded`: a call to a tool the catalog holds but the step's request did not carry, or to a
 * name no tool has (ToolSearch mode, spec 5.5): expected behaviour, the model is told to load it
 * (or search for it) first. The result
 * stays `isError: true` for the model; the web shows it as a neutral outcome too.
 * `launch_unconfirmed`: a background `Bash` start whose outcome is being reconciled (see below).
 * `handoff`: a `Platform` operation whose decision stays with a person on a web page (platform web
 * parity spec §4.4, §6): the card's title and either a relative web path (`link`, also in the
 * result text as `reviewUrl`) or a connector to connect (`connect`: the web's Connect button starts
 * the OAuth flow from the person's session). IM forwards it as a `bind` card.
 */
export const ToolViewSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("command"),
    description: z.string().max(120).optional(),
    exitCode: z.number().int().nullable(),
    timedOut: z.boolean(),
    /** Half-open UTF-16 range of formatted output in the original tool_result.content. */
    preview: z
      .object({ start: count, end: count })
      .refine(({ start, end }) => end > start, "Command preview must be nonempty")
      .optional(),
  }),
  z.object({
    kind: z.literal("edit"),
    path: z.string().max(TOOL_VIEW_PATH_MAX_CHARS),
    created: z.boolean(),
    added: count,
    removed: count,
    truncated: z.boolean(),
    file: FileStateViewSchema.optional(),
    hunks: z
      .array(
        z.object({
          oldStart: count,
          newStart: count,
          lines: z
            .array(
              z.object({
                kind: z.enum(["ctx", "add", "del"]),
                text: z.string().max(TOOL_VIEW_LINE_MAX_CHARS),
              }),
            )
            .max(TOOL_VIEW_DIFF_MAX_LINES),
        }),
      )
      .max(TOOL_VIEW_DIFF_MAX_LINES),
  }),
  z.object({
    kind: z.literal("read"),
    path: z.string().max(TOOL_VIEW_PATH_MAX_CHARS),
    fromLine: count.optional(),
    toLine: count.optional(),
    file: FileStateViewSchema.optional(),
  }),
  z.object({
    kind: z.literal("guard"),
    reason: z.enum(["not_read", "modified"]),
  }),
  z.object({ kind: z.literal("not_loaded") }),
  /**
   * A background `Bash` start the kernel sent but could not confirm (a transport loss after the
   * dispatch): the task may be running, and the kernel reconciles it under its original identity.
   * The result stays `isError: true` for the model with the same text; the web shows the row as
   * reconciling, not failed, until the task is confirmed running, finishes, or is given up
   * (`lost`). Display only.
   */
  z.object({ kind: z.literal("launch_unconfirmed"), taskId: z.string().min(1).max(64) }),
  /**
   * A `Platform` operation whose result is shown to the run's person once, read by call (the
   * initial password, the invitation link; profiles govern every approval, ruling R6): the web
   * draws the reveal under the tool row. Display only.
   */
  z.object({
    kind: z.literal("reveal"),
    reveal: z.enum(["initial_password", "invitation_link"]),
  }),
  z.object({
    kind: z.literal("handoff"),
    title: z.object({
      zh: z.string().min(1).max(HANDOFF_TITLE_MAX_CHARS),
      en: z.string().min(1).max(HANDOFF_TITLE_MAX_CHARS),
    }),
    target: z.discriminatedUnion("type", [
      z.object({
        type: z.literal("link"),
        url: z.string().max(HANDOFF_URL_MAX_CHARS).regex(HANDOFF_PATH, "a relative web path"),
      }),
      z.object({ type: z.literal("connect"), connectorId: z.string().min(1).max(100) }),
    ]),
  }),
]);
export type ToolView = z.infer<typeof ToolViewSchema>;

/**
 * Discriminated union of conversation events (`type` + `payload`). The event log is append-only;
 * payloads are validated before write and returned verbatim on read.
 */
export const ConversationEventSchema = z.discriminatedUnion("type", [
  permissionContextEvent,
  toolAskDecidedEvent,
  permissionReviewedEvent,
  permissionProfileChangedEvent,
  userMessageEvent,
  modelSwitchedEvent,
  runStartedEvent,
  modelCallEvent,
  assistantMessageEvent,
  usageEvent,
  loopCheckEvent,
  reminderEvent,
  runContextEvent,
  pluginContextEvent,
  toolsChangedEvent,
  devicePathsEvent,
  projectRootEvent,
  toolCallStartedEvent,
  createToolResultEvent(ToolViewSchema),
  connectionRequiredEvent,
  approvalRequestedEvent,
  approvalDecidedEvent,
  approvalUpdatedEvent,
  questionAskedEvent,
  questionAnsweredEvent,
  mediaExcludedEvent,
  artifactCreatedEvent,
  skillsCatalogEvent,
  hookDeniedEvent,
  networkBlockedEvent,
  deviceCodeEvent,
  subagentStartedEvent,
  subagentDispatchedEvent,
  subagentWaitingEvent,
  subagentFinishedEvent,
  subagentDeliveryEvent,
  skillForkResultEvent,
  backgroundTaskFinishedEvent,
  compactionSummaryEvent,
  compactionFailedEvent,
  compactionSkippedEvent,
  runFinishedEvent,
  runFailedEvent,
  runAbortedEvent,
  externalUserMessageEvent,
  externalMessageEvent,
  externalSendResultEvent,
  externalNoticeEvent,
  externalActivityEvent,
  externalRequestEvent,
  externalRequestAnsweredEvent,
  externalRequestClosedEvent,
  externalTurnEvent,
]);

/** Event body: discriminated union of `{ type, payload }`. */
export type ConversationEventBody = z.infer<typeof ConversationEventSchema>;
export type ConversationEventType = ConversationEventBody["type"];

/** Event persisted in the log. */
type ExternalRequestBody = Extract<ConversationEventBody, { type: "external_request" }>;
type ReadEventBody =
  | Exclude<ConversationEventBody, ExternalRequestBody>
  | (ExternalRequestBody & { payload: { localApproval?: true } });

export type ConversationEvent = ReadEventBody & {
  conversationId: string;
  seq: number;
  runId: string | null;
  createdAt: Date;
};

/**
 * An event a run absorbs at a step boundary: a person's message, a finished background task or a
 * sub-agent's delivery.
 */
export type AbsorbableEvent = Extract<
  ConversationEvent,
  { type: "user_message" | "background_task_finished" | "subagent_delivery" }
>;

/**
 * Whether `e` is absorbed like an interjection (spec 2026-11-05-background-bash-design §2.4): the
 * loop takes it at its next step boundary, `consumed_seq` moves past it, and request building
 * places it where the model call that absorbed it was built.
 */
export const isAbsorbable = (e: ConversationEvent): e is AbsorbableEvent =>
  e.type === "user_message" ||
  e.type === "background_task_finished" ||
  e.type === "subagent_delivery";

/**
 * What the person typed for a skill invocation (phase D): `/<plugin>:<name> <arguments>` (no
 * plugin: `/<name>`). Titles and eval case titles use it instead of the rendered skill in
 * `content[0]`.
 */
export const typedInvocation = (skill: {
  name: string;
  plugin?: string | undefined;
  arguments: string;
}): string =>
  `/${skill.plugin === undefined ? "" : `${skill.plugin}:`}${skill.name}${
    skill.arguments === "" ? "" : ` ${skill.arguments}`
  }`;

/** Payload of a specific event type. */
export type EventPayload<T extends ConversationEventType> = Extract<
  ConversationEventBody,
  { type: T }
>["payload"];

// Compile-time checks: zod shapes match plugin-sdk types (typecheck fails if either side drifts).
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type StripOpt<T> = T extends unknown ? { [K in keyof T]: Exclude<T[K], undefined> } : never;
// The log schema matches narrowed LogContentBlock (media blocks only accept ref); verify it stays a ContentBlock subtype.
const _blocks: Same<StripOpt<z.infer<typeof ContentBlockSchema>>, StripOpt<LogContentBlock>> = true;
const _logIsBlock: [LogContentBlock] extends [ContentBlock] ? true : false = true;
const _stop: Same<(typeof STOP_REASONS)[number], StopReason> = true;
const _effort: Same<(typeof EFFORT_ENUM)[number], Effort> = true;
void _effort;
const _usage: Same<z.infer<z.ZodObject<typeof ModelUsageShape>>, ModelUsage> = true;
// tool_result events share the callId / content / isError shape with tool_result content blocks.
type ToolResultBlock = Extract<ContentBlock, { type: "tool_result" }>;
const _toolResult: Same<
  Pick<EventPayload<"tool_result">, "callId" | "content" | "isError">,
  Omit<ToolResultBlock, "type">
> = true;
void _toolResult;
const _schedule: Same<z.infer<typeof ScheduleMarkerSchema>, ScheduleMarker> = true;
void _schedule;
const _automationEvent: Same<
  z.infer<typeof AutomationEventMarkerSchema>,
  AutomationEventMarker
> = true;
void _automationEvent;
void _blocks;
void _logIsBlock;
void _stop;
void _usage;
