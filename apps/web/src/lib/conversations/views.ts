import type { AgentProfile } from "../agents";
import type { TargetIcon } from "../conversation-targets";
import type { PersonRef } from "../people";
import type { ConversationUsage, ModelRef, ProjectState, Selection } from "./content";

/** What kind of conversation it is (kernel `ConversationKind`): `external` is a local agent's. */
export type ConversationKind = "chat" | "subagent" | "eval" | "external";

/** The state a local agent last reported for its conversation (SDK `ExternalConversationState`). */
export type ExternalConversationState = "running" | "waiting" | "idle" | "ended";

export type ExternalDisplayState =
  | ExternalConversationState
  | NonNullable<Conversation["localTurn"]>["state"];

/** An external conversation's target and state (kernel `ConversationView.external`). */
export interface ExternalConversationView {
  /** Recorded launch choices on an owned detail read. Missing values have no inferred default. */
  model?: string;
  effort?: string;
  extension: string;
  targetKey: string;
  /** The target's name for people (its newest label). */
  label: string;
  icon: TargetIcon;
  state: ExternalConversationState;
  /** Latest person-mode revision for local agents, including revoked decisions. */
  modeRevision?: number;
  /** Last revoked choice. It is never a grant and requires a new owner decision. */
  unconfirmedMode?: string;
  /** A previous personal choice revoked by archiving, eligible for explicit review. */
  archivedMode?: string;
  mode?: string;
}

export interface Conversation {
  id: string;
  orgId: string;
  kind: ConversationKind;
  entry?: "bot" | "direct" | "target";
  directReadOnly?: true;
  devicePolicy?: "none" | "auto" | "selected";
  /** The public Bot, absent on direct and local conversations. */
  agentId: string | null;
  /** The local agent a conversation is held with; null for every other kind. */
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
  title: string | null;
  /** Who wrote `title`. */
  titleSource: "generated" | "manual" | null;
  selection?: Selection;
  lastSeq: number;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  /** A sub-agent conversation's parent (null or absent for a chat conversation). */
  parentConversationId?: string | null;
  /** A sub-agent conversation's roster type. */
  subagentType?: string | null;
  /** The conversation's owner. */
  accountId?: string;
  /** The owner as a person (null when the account is gone); read with the one conversation. */
  owner?: PersonRef | null;
  /** The device it runs in, bound at the first message (null: none). */
  deviceId: string | null;
  /** The automation that started it (a `new`-mode task); null otherwise. */
  automationId?: string | null;
  /**
   * The event subject it serves (a `subject`-mode automation's conversation): the emitting
   * extension and the subject; null for any other conversation.
   */
  subject?: { source: string; kind: string; id: string; title: string } | null;
  /**
   * The device project it is bound to (project root §4.3: chosen at creation, never changed);
   * null in free mode.
   */
  project?: { name: string; path: string } | null;
  /**
   * Its latest `project_root` snapshot, wherever it lies in the log: loaded (and whether the
   * project's `AGENTS.md` was found) or why the project is unavailable; null before the first run
   * start recorded one (and in a list row).
   */
  projectState?: ProjectState | null;
  /** What it is doing now: a run in progress, or waiting for me. */
  activity: "running" | "waiting" | null;
}

/** The agent's name and the avatar half of its profile, as the agents API returns them. */
export interface ConversationAgent {
  id: string;
  name: string;
  profile: Pick<AgentProfile, "avatar" | "updatedAt">;
}

/**
 * A row of the by-time list: the conversation and its agent (null only in a rare race, when the
 * agent became invisible between the kernel's two reads).
 */
export type ConversationListRow = Conversation & {
  /** Confirmed by the kernel independently of the target's reported activity. */
  localProcess?:
    | { state: "stopped"; resume: "attempt" | "new_conversation" | "unknown" }
    | { state: "running" | "idle"; remainingMs: number };
  agent: ConversationAgent | null;
  unread?: boolean;
  pendingActions?: ("approval" | "question" | "unknown")[];
};

/**
 * What narrows my conversations (web order §2.1): a title substring (`q`, case-insensitive), a run
 * state, and the archived list instead of the live one. A blank `q` and state `all` are omitted
 * (the kernel rejects `?q=`); `q` is cut to the kernel's 100 characters.
 */
export type ConversationSearch = {
  entry?: "direct" | "bot" | "target";
  q?: string;
  state?: "all" | "running" | "waiting";
  archived?: boolean;
};

/** A parent conversation's sub-agent (`GET .../conversations/:id/subagents`). */
export interface SubagentView {
  id: string;
  agentType: string;
  description: string;
  /** The latest run's status (`runs.status`). */
  status: string;
  /** Tool calls of the latest run. */
  toolCalls: number;
  startedAt: string;
  finishedAt: string | null;
  usage: ConversationUsage;
  pendingApprovalIds: string[];
  pendingQuestionIds: string[];
  /** The pending questions that are watched waits: a subset of `pendingQuestionIds`. */
  watchedQuestionIds?: string[];
}

/**
 * One agent of a conversation tree (`GET …/agent-tree`, agent map spec §8): the root conversation
 * or a sub-agent at any depth. `idle`: no run is active and the latest one completed (or none ran).
 */
export interface AgentTreeNode {
  id: string;
  /** A sub-agent's dispatched description; the root's title ("" before it has one). */
  description: string;
  /** The sub-agent type; null for the root (and a sub-agent without one). */
  agentType: string | null;
  status: "queued" | "running" | "waiting" | "completed" | "failed" | "aborted" | "idle";
  model: ModelRef | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** The wall time of its own runs (a running run up to now). */
  durationMs: number;
  /** The tokens of its own runs (never its descendants'). */
  tokens: number;
  toolCalls: number;
  /** The sub-agents it dispatched, oldest first. */
  children: AgentTreeNode[];
}

/** A background `Bash` task's status (kernel `BackgroundTaskStatus`). */
export type BackgroundTaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "timed_out"
  | "lost";

/** A background task (`GET .../conversations/:id/background-tasks`). */
export interface BackgroundTaskView {
  id: string;
  /** The conversation the task was asked for. */
  conversationId: string;
  /** The sub-agent (child conversation) that started it; null for the conversation's own. */
  subagentId: string | null;
  description: string;
  command: string;
  status: BackgroundTaskStatus;
  exitCode: number | null;
  lostReason: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** A stop is under way (another request is handling it); the task still runs. */
  stopping: boolean;
  /** With `stopping`: the stop is recorded and owed, no attempt under way (waits for the device). */
  stopWaiting: boolean;
  /** Why the owed stop's last attempt did not settle; null when none failed. */
  stopFailure: "unreachable" | "failed" | null;
  /** The start was sent but not confirmed yet: the kernel is reconciling it. */
  starting: boolean;
}

/**
 * Why a task's output cannot be read live (kernel `OutputUnavailable`): the reason and where the
 * task ran, a `local` device or a `cloud` sandbox.
 */
export interface BackgroundTaskUnavailable {
  reason:
    | "starting"
    | "not_started"
    | "device_offline"
    | "suspended"
    | "rebuilt"
    | "output_missing"
    | "no_access"
    | "unavailable"
    | "read_failed";
  /** The provider of the device the task ran on; null when none is known. */
  provider: string | null;
}

/**
 * The end of a task's output (`live`: read from the environment; `event`: the finish's last
 * lines, with why it was not read live).
 */
export interface BackgroundTaskOutput {
  text: string;
  truncated: boolean;
  source: "live" | "event";
  unavailable?: BackgroundTaskUnavailable;
}
