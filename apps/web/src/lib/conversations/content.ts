import type { OrgRole } from "../members";

/**
 * Shared content blocks, attachments, forms, tokens, usage, and queue types for the kernel
 * conversation API (browser view: only fields used by the UI; timestamps are JSON strings).
 */

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; callId: string; content: string; isError: boolean }
  /**
   * An uploaded attachment (only in user messages): the log holds a reference, the bytes come by
   * download. `size` (bytes) is display metadata for the chip; it never follows the block to a model.
   */
  | { type: "image"; mediaType: string; source: MediaSource; name?: string; size?: number }
  | { type: "document"; mediaType: string; source: MediaSource; name?: string; size?: number }
  /** An attachment the model only gets a reference to (an xlsx, say), same rules as the others. */
  | { type: "file"; mediaType: string; source: MediaSource; name?: string; size?: number };

/**
 * A media block's source: only `ref` in the log (bytes never enter it). The events API serves the
 * stored payloads, so a block logged before the file library names its file `attachmentId` (the
 * same id): read the id with {@link refId}.
 */
export type MediaSource = { kind: "ref"; fileId: string };

/** The file id a media ref names, whichever key it was logged under. */
export const refId = (source: MediaSource): string =>
  source.fileId ?? (source as { attachmentId?: string }).attachmentId ?? "";

type FormText = string | { zh: string; en: string };

/**
 * Resources attached to a user message (the kernel reads the content; only metadata is stored
 * here). `appId` / `appName` are the connector's id and name: event payload field names remain
 * unchanged after renaming "app" to "connector" (kernel C27).
 */
export interface MessageAttachment {
  appId: string;
  appName: string;
  uri: string;
  name: string;
}

/** Interactive form (`form` of a kernel input request, matching plugin-sdk's `InputForm`). */
export interface InputForm {
  title: FormText;
  /** External page the user needs to open in a browser (MCP URL-mode elicitation). */
  url?: string;
  /** Longer text under the title (plugin-sdk `InputForm.body`). */
  body?: FormText;
  fields: {
    key: string;
    label: FormText;
    description?: FormText;
    schema: Record<string, unknown>;
    multiSelect?: boolean;
    allowOther?: boolean;
    required?: boolean;
    /** Buttons in place of the control (plugin-sdk `InputForm` `choices`). */
    choices?: { value: string | boolean; label: FormText }[];
  }[];
}

export type FormAnswer = Record<string, string | number | boolean | string[]>;

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "other" | "aborted";

/** The `skill` of a person's invocation message (kernel `user_message.skill`, phase D). */
export interface SkillInvocationRecord {
  id: string;
  version: number;
  source: string;
  /** The skill's bare name. */
  name: string;
  plugin?: string;
  /** As typed (trimmed). */
  arguments: string;
  mode: "inline" | "fork";
  /** Fork only: the sub-agent type it ran as. */
  agentType?: string;
  /**
   * Written by the kernel at a template sub-agent's dispatch (one per template skill, after the
   * task): nobody typed it; shown with the task.
   */
  template?: true;
}

/** How a sub-agent's run ended (`subagent_finished.status`). */
export type SubagentEndStatus =
  | "completed"
  | "max_steps"
  | "max_duration"
  | "budget"
  | "max_output"
  | "aborted"
  | "timed_out"
  | "failed";

/** Token usage summed over events (`GET .../usage`, a `subagent_finished`). */
export interface ConversationUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Classified writes only. Older events can contribute to the total alone. */
  cacheWriteByTtl?: { ttl: number; tokens: number }[];
}

/**
 * Who may decide an approval (display only): the assigned member, else the escalation role
 * (`approval_requested`, and a sub-agent's in `subagent_waiting`, where only an approval has it).
 */
export interface Approver {
  requestedFor?: string | null;
  approverRole?: OrgRole | null;
}

/**
 * A `project_root` event's payload (kernel `events.ts`): the project and its root, its `AGENTS.md`
 * when found, its skills (name, description, digest), or why it is unavailable (then no
 * `AGENTS.md` and no skills).
 */
export interface ProjectRootPayload {
  project: string;
  root: string;
  agentsMd?: string;
  agentsMdTruncated?: true;
  skills: { name: string; description: string; digest: string }[];
  skillsTruncated?: true;
  unavailable?: {
    reason: "gone" | "outside_mode" | "unreadable" | "unsupported" | "removed";
    message: string;
  };
}

/** The state a conversation's latest `project_root` records (kernel `ProjectState`). */
export type ProjectState =
  | { loaded: true; agentsMd: boolean }
  | { unavailable: NonNullable<ProjectRootPayload["unavailable"]>["reason"] };

export interface ModelRef {
  provider: string;
  model: string;
}

/** The model / effort a person switched to; nulls = the agent's own. */
export interface Selection {
  model: ModelRef | null;
  effort: string | null;
}

/** At most this many conversations a message references (kernel `MAX_CONVERSATION_REFS`). */
export const MAX_CONVERSATION_REFS = 3;

/** One referenced conversation as a logged `user_message` names it (`payload.conversationRefs`). */
export interface ConversationRefMeta {
  id: string;
  /** The title at send time; null: untitled. */
  title: string | null;
  /** `summary`: built from its latest compaction summary; `excerpt`: from its last messages. */
  source: "summary" | "excerpt";
  /** The highest seq read from it. */
  upToSeq: number;
}

/** The marker that stands for one token in a message's `text` (U+FFFC; composer inline tokens §3.1). */
export const TOKEN_MARKER = "\uFFFC";

/**
 * One inline token of a message (kernel `MessageToken`, composer inline tokens spec §3.1): its
 * place in `text` is a {@link TOKEN_MARKER}, in order.
 */
export type MessageToken =
  | { type: "connector"; connectorId: string }
  | { type: "resource"; connectorId: string; uri: string }
  | { type: "file"; id: string }
  | { type: "projectFile"; path: string }
  | { type: "conversation"; id: string };

/** Where a logged token's placeholder stands (kernel `payload.inline`; display only). */
export interface InlineEntry {
  kind: MessageToken["type"];
  /** UTF-16 offsets into `content[0]`, or into `skill.arguments` for an invocation. */
  start: number;
  end: number;
  label: string;
  ref:
    | { connectorId: string; uri?: string }
    | { fileId: string }
    | { path: string }
    | { id: string };
}

/**
 * A message an older version queued (kernel `QueueItem`): not in the log until the kernel sends it
 * after a run. Nothing new is queued (run input spec 2026-11-07 D3); the web only lists leftovers.
 */
export interface QueueItem {
  id: string;
  text: string;
  files: { attachmentId: string; name: string; mediaType: string }[];
  attachments: { connectorId: string; name: string; uri: string }[];
  clientMessageId: string;
  /** The model / effort pick the message switches to when sent (null: none). */
  model: ModelRef | null;
  effort: string | null;
  createdAt: string;
  position: number;
  /** A queued skill invocation (phase D): `text` is its arguments. */
  skill?: { name: string; arguments: string; mode: "inline" | "fork" };
}

/** Why the queue paused (kernel `QueuePauseReason`; absent when not recorded). */
export type QueuePauseReason =
  | "direct_disabled"
  | "run_ended"
  | "author_cannot_send"
  | "skill_not_invocable";
