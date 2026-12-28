import type { Effort } from "../agents";
import type { ModelRef } from "../conversations";

/**
 * Types and constants for the kernel's automations API
 * (`packages/kernel/src/automations/automations.controller.ts`, spec 2026-11-11-scheduled-tasks §10;
 * only the fields the UI uses). Web code never imports kernel code.
 */

/** One clause of an event trigger's filter (every clause must match the event's facts). */
export interface EventFilterClause {
  fact: string;
  op: "eq" | "in" | "contains";
  value: string | number | boolean | string[];
}

/**
 * A time trigger, or an event trigger (collaboration spec §4.1): events of `types` from the
 * extension `source`. An event automation has no zone and no next run time.
 */
export type AutomationTrigger =
  | { kind: "cron"; expr: string; timeZone: string }
  | { kind: "once"; at: string; timeZone: string }
  | { kind: "event"; source: string; types: string[]; filter: EventFilterClause[] };

/** The time triggers: the ones the schedule editor and the calendar read. */
export type AutomationTimeTrigger = Exclude<AutomationTrigger, { kind: "event" }>;

/**
 * `subject`: one conversation per event subject (collaboration spec §4.5); it needs an event
 * trigger, and `chat` needs a time one.
 */
export type AutomationMode = "new" | "conversation" | "chat" | "subject";

/** What a question asked in an unattended run does (`null` on an automation: the org's default). */
export type UnattendedAsk = "fail" | "wait";

/**
 * Who made an automation: its owner, or the platform from the owner's acceptance rule for a
 * source that assigns work (it accepts that source's work for its agent, collaboration spec §4.4).
 */
export type AutomationOrigin = "person" | "acceptance" | "plugin";

/** What work a source assigns to me does: run it, offer it in my inbox, or nothing. */
export type AcceptanceMode = "auto" | "confirm" | "off";

export interface AutomationChat {
  connectionId: string;
  chatId: string;
  chatType: "dm" | "group";
}

export type AutomationStatus = "active" | "paused" | "ended";

export const PAUSE_REASONS = [
  "creator",
  "admin",
  "failures",
  "creator_inactive",
  "agent_gone",
  "target_gone",
  "conversation_gone",
  "org_disabled",
  "expired",
  "invalid_schedule",
  "template_removed",
  "plugin_off",
] as const;
export type AutomationPauseReason = (typeof PAUSE_REASONS)[number];

export type TaskRunStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export const SKIP_REASONS = [
  "missed",
  "overlap",
  "rate_limited",
  "queue_paused",
  "removed",
  "device_offline",
  "creator_inactive",
  "agent_gone",
  "target_gone",
  "conversation_gone",
  "org_disabled",
  "plugin_disabled",
  "unsupported_target",
  "task_deleted",
  "task_paused",
  "subject_rate",
] as const;
export type TaskRunSkipReason = (typeof SKIP_REASONS)[number];

export { EFFORTS as AUTOMATION_EFFORTS } from "../agents";
export type AutomationEffort = Effort;

export interface Automation {
  deviceGrantRevision: number;
  id: string;
  orgId: string;
  /** The creator: every run acts as this account. */
  accountId: string;
  agentId: string;
  name: string;
  prompt: string;
  trigger: AutomationTrigger;
  mode: AutomationMode;
  conversationId: string | null;
  chat: AutomationChat | null;
  /** Null: the agent's model. */
  model: ModelRef | null;
  /** Null: the agent's effort. */
  effort: string | null;
  deviceId: string | null;
  /** Null: the org's default. */
  unattendedAsk: UnattendedAsk | null;
  origin: AutomationOrigin;
  status: AutomationStatus;
  pauseReason: AutomationPauseReason | null;
  pausedBy: string | null;
  /** The next fire time, jitter included; null when not active (and for an event automation). */
  nextRunAt: string | null;
  jitterSeconds: number;
  expiresAt: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
  /** The plugin template it was activated from (`origin: plugin`), else null. */
  templateRef: AutomationTemplateRef | null;
  /** `available`: its template changed since; the owner applies or dismisses the update. */
  templateUpdate: "available" | null;
  /** Null: the org's coalescing window. */
  coalesceSeconds: number | null;
}

export interface AutomationTemplateRef {
  plugin: string;
  name: string;
  version: string;
  hash: string;
}

type Localized = string | { en: string; zh?: string };

/** A plugin's automation template offered to me (`GET automations/templates`). */
export interface OfferedAutomationTemplate {
  plugin: string;
  version: string;
  name: string;
  title: Localized;
  description: Localized;
  agent: string;
  prompt: string;
  trigger: { kind: "cron"; expr: string } | { kind: "event"; types: string[]; filter: unknown[] };
  mode: "new" | "subject";
  grants: { toolKey: string; connector?: string }[];
  unattendedAsk: UnattendedAsk | null;
  coalesceSeconds: number | null;
  hash: string;
  activeAutomationId: string | null;
}

export interface AutomationTemplatePreview {
  template: OfferedAutomationTemplate;
  previewHash: string;
  grants: OfferedAutomationTemplate["grants"];
  prompt: string;
}

export type ActivationAgent = { kind: "new" } | { kind: "existing"; agentId: string };

/** What applying a template update changes; absent fields stay as they are. */
export interface AutomationTemplateDiff {
  prompt?: [string, string];
  trigger?: [AutomationTrigger, TriggerInput];
  mode?: [string, string];
  coalesceSeconds?: [number | null, number | null];
  unattendedAsk?: [string | null, string | null];
  grantsAdded: string[];
  grantsRemoved: string[];
  hash: string;
  version: string;
}

/** A template's text in the locale (English when it has no translation). */
export function localizedText(t: Localized, locale: string): string {
  if (typeof t === "string") return t;
  return locale.startsWith("zh") && t.zh ? t.zh : t.en;
}

/** The latest settled non-trial run of a task, as the list carries it. */
export interface TaskLastRun {
  status: "completed" | "failed" | "skipped";
  skipReason: TaskRunSkipReason | null;
  /** When it fired (its tick for a skipped one). */
  at: string;
}

/** A task in a list, with its latest settled run. */
export type AutomationListItem = Automation & { lastRun: TaskLastRun | null };

/** A chat a `chat` task can post into (`GET …/automations/chat-targets`). */
export interface ChatTarget {
  connectionId: string;
  connectionName: string;
  plugin: string;
  /** The connection's agent: the task's agent. */
  agentId: string;
  chatId: string;
  chatType: "dm" | "group";
  label: string;
}

/** Why a tool can't be approved in advance (kernel `GrantRefusalCode`). */
export type GrantRefusal =
  | "forbidden"
  | "not_grantable"
  | "not_available"
  | "needs_role"
  | "fixed_ask"
  /** A network grant outside the org's allowlist: only an org admin can add the host. */
  | "needs_admin"
  /** A network grant the task's device cannot take (Docker mode or an older program). */
  | "device_refuses";

/** One of an agent's tools as the grant picker offers it (`GET …/automations/grantable-tools`). */
export interface GrantableTool {
  key: string;
  title: string | null;
  source: "builtin" | "plugin" | "connector";
  connectorId: string | null;
  grantable: boolean;
  reason: GrantRefusal | null;
}

export interface TaskRun {
  id: string;
  taskId: string;
  /** The tick; null for an event run. */
  scheduledFor: string | null;
  firedAt: string | null;
  trial: boolean;
  conversationId: string | null;
  runId: string | null;
  status: TaskRunStatus;
  skipReason: TaskRunSkipReason | null;
  error: string | null;
  /**
   * Tool keys refused for lack of a grant; `connection:<slug>` for a connector to connect;
   * `network:<host>` for a domain the run was refused; `review:<class>` for a call the command
   * review held (never a grant).
   */
  missingGrants: string[];
}

/**
 * A tool the task may use without asking, or a domain (`toolKey: "network:<host>"`, `specHash:
 * "network"`, no connector: its unattended runs may reach the host on the task's device).
 */
export interface AutomationGrant {
  toolKey: string;
  specHash: string;
  connectorId: string | null;
  /**
   * The tool changed since it was approved: the approval no longer applies (spec §7); null when
   * the kernel could not read the agent's tools just now. Always false for a domain.
   */
  stale?: boolean | null;
}

/** When a time task fires, before the zone is fixed. */
export type TimeTriggerInput = { kind: "cron"; expr: string } | { kind: "once"; at: string };

/** An event trigger as the body sends it (a missing filter keeps every event of the types). */
export type EventTriggerInput = {
  kind: "event";
  source: string;
  types: string[];
  filter?: EventFilterClause[];
};

/** The create / patch body's `trigger`. */
export type TriggerInput = TimeTriggerInput | EventTriggerInput;

export interface AutomationCreateBody {
  deviceId?: string;
  agentId: string;
  name: string;
  prompt: string;
  trigger: TriggerInput;
  /** The browser's zone: used only when the account has none. */
  timeZone?: string;
  mode: AutomationMode;
  conversationId?: string;
  chat?: AutomationChat;
  model?: ModelRef;
  effort?: AutomationEffort;
  expiresAt?: string | null;
  /** Tools by key, domains as `network:<host>` (one exact host). */
  grants?: { toolKey: string }[];
  /** Event automations: this one's coalescing window; absent or null = the org's. */
  coalesceSeconds?: number | null;
  /** Absent or null: the org's default. */
  unattendedAsk?: UnattendedAsk | null;
}

export interface AutomationUpdateBody {
  deviceId?: string | null;
  agentId?: string;
  name?: string;
  prompt?: string;
  trigger?: TriggerInput;
  timeZone?: string;
  mode?: AutomationMode;
  conversationId?: string | null;
  chat?: AutomationChat | null;
  model?: ModelRef | null;
  effort?: AutomationEffort | null;
  expiresAt?: string | null;
  unattendedAsk?: UnattendedAsk | null;
  coalesceSeconds?: number | null;
}

/** The org's automations settings (`orgs.settings.automations`, spec §9). */
export interface AutomationsSettings {
  enabled: boolean;
  minIntervalMinutes: number;
  maxTasksPerMember: number;
  maxTasksPerOrg: number;
  maxRunsPerHour: number;
  defaultExpiryDays: number | null;
  catchUpWindowMinutes: number;
  unattendedAsk: "fail" | "wait";
  pauseAfterFailures: number;
  /** Event automations: the chain depth past which an event is not dispatched. */
  maxEventDepth: number;
  /** Event automations: the window, in seconds, that coalesces one subject's events. */
  coalesceSeconds: number;
  /** Event automations: up to this many runs of one automation for one subject per hour. */
  maxEventRunsPerSubjectPerHour: number;
  /**
   * What a directed event (work assigned to a member and their agent) does for a member who set no
   * acceptance rule for its source.
   */
  directedDefault: AcceptanceMode;
  /** The trigger sources (extension names) whose events fire no automation of the org. */
  eventSourcesOff: string[];
}

/** The defaults of spec §9. */
export const AUTOMATION_SETTINGS_DEFAULTS: AutomationsSettings = {
  enabled: true,
  minIntervalMinutes: 60,
  maxTasksPerMember: 20,
  maxTasksPerOrg: 200,
  maxRunsPerHour: 60,
  defaultExpiryDays: null,
  catchUpWindowMinutes: 60,
  unattendedAsk: "fail",
  pauseAfterFailures: 5,
  maxEventDepth: 8,
  coalesceSeconds: 30,
  maxEventRunsPerSubjectPerHour: 12,
  directedDefault: "auto",
  eventSourcesOff: [],
};

/**
 * A task as the calendar's empty state reads it (`GET …/automations/next-runs`): whether it is
 * active and when it fires next.
 */
export type AutomationNextRun = Pick<Automation, "id" | "status" | "nextRunAt">;

/** One fact of an event type: its value type and whether a filter may name it. */
export interface EventFactDecl {
  type: "string" | "number" | "boolean" | "string[]";
  name: { zh: string; en: string };
  filterable: boolean;
}

/** One event type of a trigger source. A directed one cannot trigger an automation. */
export interface EventTypeDecl {
  type: string;
  name: { zh: string; en: string };
  directed: boolean;
  facts: Record<string, EventFactDecl>;
}

/** A trigger source that serves the org (`GET …/automations/event-sources`). */
export interface EventSource {
  source: string;
  name: { zh: string; en: string };
  events: EventTypeDecl[];
}

/** My rule for one source that assigns work (`GET …/automations/acceptance`). */
export interface AcceptanceRule {
  source: string;
  name: { zh: string; en: string };
  /** Null: I follow the org's default. */
  mode: AcceptanceMode | null;
}

export interface AcceptanceRules {
  items: AcceptanceRule[];
  /** The org's default for a source I set no rule for. */
  directedDefault: AcceptanceMode;
}

// ---- the calendar (calendar spec §5.1: `GET …/automations/calendar`) ----

/** A task an item of the calendar names. */
export interface CalendarTask {
  id: string;
  name: string;
  agentId: string;
  accountId: string;
  status: AutomationStatus;
  pauseReason: AutomationPauseReason | null;
  trigger: AutomationTrigger;
  mode: AutomationMode;
  jitterSeconds: number;
  nextRunAt: string | null;
}

/** A recorded run or a planned occurrence. */
export type CalendarItem =
  | {
      kind: "run";
      taskId: string;
      /** The task run's id. */
      id: string;
      /** The tick (before jitter), or the request time of a manual run. */
      scheduledFor: string;
      firedAt: string | null;
      status: TaskRunStatus;
      skipReason: TaskRunSkipReason | null;
      trial: boolean;
      manual: boolean;
      /** Null for another member's run (an admin's org-wide view), as `error` and `missingGrants`. */
      conversationId: string | null;
      error: string | null;
      missingGrants: number | null;
    }
  | {
      kind: "occurrence";
      taskId: string;
      /** The tick, before jitter. */
      scheduledFor: string;
      /** When it fires: the tick plus the task's jitter. */
      at: string;
    };

/** A dense task's items of one viewer-local day, summarized. */
export interface CalendarCollapsed {
  taskId: string;
  /** YYYY-MM-DD in the request's zone. */
  day: string;
  count: number;
  upcoming: number;
  running: number;
  completed: number;
  failed: number;
  skipped: number;
  first: string;
  last: string;
}

export interface CalendarAnswer {
  tasks: CalendarTask[];
  items: CalendarItem[];
  collapsed: CalendarCollapsed[];
  /** Nothing is returned after it (42 days ahead, or where a limit cut the range). */
  horizon: string;
  /** A limit cut the range at a whole day: the days from `horizon` on are not loaded. */
  truncated: boolean;
}

export interface CalendarParams {
  /** ISO instants, `from < to`, at most 43 days (2 with `taskId`). */
  from: string;
  to: string;
  /** The viewer's IANA zone (the local days dense tasks are counted in). */
  timeZone: string;
  /** Every task of the org (org admins). */
  all: boolean;
  /** Only this task, never collapsed (the run panel's day list). */
  taskId?: string;
}

/** How many runs the task page lists (the kernel's most, paged on the client). */
export const RUNS_SHOWN = 200;
