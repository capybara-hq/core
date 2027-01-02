import type { EventFilter, LocalizedName, TriggerEventDeclaration } from "@capybara-hq/plugin-sdk";
import type { ModelRef } from "../../agents/definition.js";
import type { PersonRef } from "../../identity/account-avatar.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { GrantRefusalCode } from "../grant-rules.js";
import type {
  Automation,
  AutomationChat,
  AutomationGrant,
  AutomationMode,
  AutomationPauseReason,
  AutomationTemplateRef,
  AutomationUnattendedAsk,
  TaskRun,
} from "../types.js";

/**
 * When a task fires, before the zone is fixed (spec §5); or on events of `types` from the
 * extension `source` that match `filter` (absent: every event of the types).
 */
export type TriggerInput =
  | { kind: "cron"; expr: string }
  | { kind: "once"; at: string }
  | { kind: "event"; source: string; types: string[]; filter?: EventFilter };

/** An event trigger input. */
export type EventTriggerInput = Extract<TriggerInput, { kind: "event" }>;

/**
 * A task as the web calendar's empty state needs it (`GET …/automations/next-runs`): whether it is
 * active and when it fires next (the next planned run, or "all paused").
 */
export type AutomationNextRun = Pick<Automation, "id" | "status" | "nextRunAt">;

/** One trigger source that serves an org, as the automation form offers it. */
export interface EventSourceView {
  source: string;
  name: LocalizedName;
  events: TriggerEventDeclaration[];
}

/** The org preference and upstream pause for one registered, eligible trigger source. */
export interface EventSourceSetting {
  source: string;
  name: LocalizedName;
  enabled: boolean;
  platformAllowed: boolean;
}

/** An automation that needs its creator's attention (spec §8): the inbox item's payload. */
export interface AutomationAttention {
  taskId: string;
  name: string;
  /**
   * `missing_grants`: the latest run was refused tools or connections the task lacks; `failed`:
   * the latest settled run of an active task failed (its start included); else the pause reason.
   */
  reason: AutomationPauseReason | "missing_grants" | "failed";
  /** The person who paused the task (`reason: "admin"` names the admin); else null. */
  pausedBy: PersonRef | null;
  /**
   * `missing_grants` only: tool keys the latest run was refused and the task has no grant for now,
   * `connection:<slug>` (connect that connector), or `network:<host>` (a domain the run was
   * refused: the task has no grant for it, or the org's network allowlist no longer admits it).
   * Never a `review:<class>` entry: a call the command review held shows on the task run only.
   */
  missing: string[];
  /** The subset of `missing` the creator cannot pre-approve (the tool needs a higher role). */
  needsRole: string[];
  /**
   * The `network:<host>` keys of `missing` outside the org's network allowlist: only an org admin
   * can add the host (network ask-to-allow spec §8.3); the creator cannot pre-approve them.
   */
  needsAdmin: string[];
  /** `failed` only: the run's error; else null. */
  error: string | null;
  /** When the pause happened, or when the refused or failed run was due. */
  at: Date;
}

/**
 * A tool the creator pre-approves for the task; the service resolves its current `spec_hash`. Or a
 * domain (`toolKey: "network:<host>"`, network ask-to-allow spec §8.1): one exact host the task's
 * unattended runs may reach on the task's device, checked by `networkGrantRefusal`.
 */
export interface GrantInput {
  toolKey: string;
  /** The connector the tool comes from; when given it must be the tool's own. */
  connectorId?: string;
}

export interface CreateTaskInput {
  agentId: string;
  name: string;
  prompt: string;
  trigger: TriggerInput;
  /** Absent: the creator's effective zone (account, browser, org, UTC). */
  timeZone?: string;
  mode: AutomationMode;
  /** `conversation` mode only. */
  conversationId?: string;
  /** `chat` mode only. */
  chat?: AutomationChat;
  /**
   * `new` mode only (a conversation or chat task runs with that conversation's selection and
   * device): the model, which must resolve for the org, and an effort it declares.
   */
  model?: ModelRef;
  effort?: string;
  deviceId?: string;
  /**
   * When the task ends; it must lie in the future. Absent or null: for a cron or event task, now +
   * the org's `defaultExpiryDays` when set; otherwise never.
   */
  expiresAt?: Date | null;
  grants?: GrantInput[];
  /** What a question in an unattended run does; absent or null: the org's default. */
  unattendedAsk?: AutomationUnattendedAsk | null;
  /** Overrides the org's coalescing window; absent or null: the org's. */
  coalesceSeconds?: number | null;
  /** Internal (never from a request body): activated from a plugin automation template. */
  fromTemplate?: AutomationTemplateRef;
}

/**
 * Fields to change; `null` clears an optional one (`expiresAt: null` is the org's default expiry
 * for a cron or event task, as on create). Grants change through their own methods.
 */
export interface UpdateTaskInput {
  agentId?: string;
  name?: string;
  prompt?: string;
  trigger?: TriggerInput;
  timeZone?: string;
  mode?: AutomationMode;
  conversationId?: string | null;
  chat?: AutomationChat | null;
  model?: ModelRef | null;
  effort?: string | null;
  deviceId?: string | null;
  expiresAt?: Date | null;
  unattendedAsk?: AutomationUnattendedAsk | null;
  /** Overrides the org's coalescing window; absent or null: the org's. */
  coalesceSeconds?: number | null;
}

/** Only server entry points choose the caller. Grant approval remains a separate check. */
export type AutomationCaller = { kind: "web" } | { kind: "conversation"; conversationId: string };

/**
 * Where a grant write comes from: `session` only for a person in a signed-in web session (not a
 * personal access token, the Platform tool or the automation tools). Network domains are approved
 * only there (network ask-to-allow spec §8.1): an agent must never pre-approve a domain for itself.
 */
export type GrantWriteSource = {
  caller: AutomationCaller;
  approvedBy: "session" | "personal-confirmation" | "none";
};

/** Grant resolution source, including internal revalidation on agent changes. */
export type GrantApprovalSource = GrantWriteSource | { approvedBy: "revalidation" };

/** Who acts on a task: the service reads their live role itself and decides by that one. */
export interface AutomationActor {
  accountId: string;
}

/** One of the agent's tools as the task form offers it (`GET …/automations/grantable-tools`). */
export interface GrantableTool {
  key: string;
  /** The tool's display title, when it declares one. */
  title: string | null;
  source: "builtin" | "plugin" | "connector";
  connectorId: string | null;
  grantable: boolean;
  /** Why not, when not grantable. */
  reason: GrantRefusalCode | null;
}

/**
 * A grant as the task page shows it: `stale` when the tool's definition changed or the tool left
 * (spec §7); null when the agent's tools cannot be read now.
 */
export interface AutomationGrantView extends AutomationGrant {
  stale: boolean | null;
}

/** An agent's tools by key, as `AutomationsService` checks grants against them. */
export type AgentToolFacts = Map<string, { specHash: string; requiredRole?: OrgRole }>;

/** The latest settled (completed, failed or skipped) non-trial run of a task. */
export interface TaskLastRun {
  status: "completed" | "failed" | "skipped";
  skipReason: TaskRun["skipReason"];
  /** When it fired; its tick for a skipped one. */
  at: Date;
}

/** A task with its creator as a person (null when the account is gone). */
export type AutomationView = Automation & { account: PersonRef | null };

/** A task in a list, with its latest settled run. */
export type AutomationListItem = AutomationView & { lastRun: TaskLastRun | null };

/**
 * A chat the creator can point a `chat` task at (spec §8): their DM with a connection's bot
 * (a thread row of theirs, archived included), or a group they have talked in when the channel
 * has threads.
 */
export interface ChatTarget {
  connectionId: string;
  connectionName: string;
  plugin: string;
  /** The connection's agent: a chat task's agent. */
  agentId: string;
  chatId: string;
  chatType: "dm" | "group";
  /** A name for people: the connection's name (and the group's chat id). */
  label: string;
}

/** A task target mode and its associated destination fields. */
export interface TaskTarget {
  mode: AutomationMode;
  conversationId: string | null;
  chat: AutomationChat | null;
}

/** A task's model, effort, and device selection. */
export interface TaskPick {
  model: ModelRef | null;
  effort: string | null;
  deviceId: string | null;
}

/** The refusal of a network grant written outside a person's web session. */
export const NETWORK_GRANT_NEEDS_PERSON =
  "Network domains are approved on the task page by a person.";

/** Why a git push grant needs a person (sandbox git credentials spec §7). */
export const GIT_GRANT_NEEDS_PERSON = "Git pushes are approved on the task page by a person.";

export const RUNS_DEFAULT = 50;
export const RUNS_MAX = 200;
export const DAY_MS = 86_400_000;
/** Longest task name and prompt, in characters. */
export const NAME_MAX = 200;
export const PROMPT_MAX = 20_000;

/** A DM thread's key on `channel_threads` (`channels/threads.ts` `threadKeyOf`). */
export const DM_THREAD_PREFIX = "dm:";
