import type { ConversationSource } from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../../agents/definition.js";
import type { AgentConversationKind } from "../../conversations/conversation-agent.js";
import type { IdleMode } from "../../db/kernel-schema.js";
import type { LeaseHandle } from "../../infra/lock/lock.service.js";
import type { RunAbortBy } from "../abort.js";
import type { CompactOrigin } from "../compaction.service.js";
import type { Lease } from "../conversation-lock.js";
import type { WaitingFor } from "../loop.js";

/** Delay before retrying a job when the conversation lock is held by another worker. */
export const LOCK_BUSY_DELAY_MS = 1000;
/** Delay before retrying a job when the org run concurrency quota is full. */
export const QUOTA_FULL_DELAY_MS = 2000;
/** Maximum BullMQ stalled recoveries allowed before a run job fails permanently. */
export const MAX_STALLED_COUNT = 3;
/** Minimum grace window during shutdown for post-job follow-ups (ensureRun, failure settlement). */
export const FOLLOW_UP_MIN_WAIT_MS = 250;
/** Page size when scanning absorbable mid-run events. */
export const READ_PAGE = 500;
/**
 * Retry delays when the post-run ensureRun fails (3 retries after the first try). In-process timers:
 * this is follow-up work for a job this process just finished, tracked and time-bounded by close().
 * If every try fails the conversation is not stuck: the `run-orphan-check` repairs it (SSE and reads
 * no longer call ensureRun). The ladder only shortens recovery from common transient failures.
 */
export const ENSURE_RETRY_DELAYS_MS = [200, 1000, 3000] as const;

/** Optional provider: the run worker's {@link RunHooks} (tests). */
export const RUN_HOOKS = Symbol("RUN_HOOKS");

/** Test hooks and timing overrides for {@link RunWorker}. */
export interface RunHooks {
  /**
   * Called after a terminal event is committed and before releasing the quota slot and conversation
   * lock (used to stage messages arriving at the exact end of a run).
   */
  beforeRelease?(runId: string, conversationId: string): Promise<void>;
  /** Conversation lock TTL in milliseconds, defaulting to `runtime.jobLockMs` (shortened in tests to trigger renewal). */
  lockTtlMs?: number;
  /** Called before each post-run ensureRun attempt (0-based); throwing simulates a failed attempt. */
  beforeEnsureRun?(conversationId: string, attempt: number): Promise<void>;
  /** Called after a run job read the run's status, before it takes the conversation lock. */
  afterRunRead?(runId: string, conversationId: string): Promise<void>;
  /** Called with the conversation lock held, before a queued run's `run_started` is written. */
  beforeRunStarted?(runId: string, conversationId: string): Promise<void>;
  /** Called with the conversation lock held, before a queued run's status becomes `running`. */
  beforeRunning?(runId: string, conversationId: string): Promise<void>;
}

/** Per-process state and handles owned while executing a single run job. */
export interface ActiveRun {
  shutdown: AbortController;
  executionAbort: AbortController;
  /** Shutdown exceeded budget: abandon local execution so BullMQ stalled recovery hands it to another worker. */
  abandoned: boolean;
  /** Conversation lock lost during renewal: treat like shutdown without writing terminal state or releasing the lock. */
  leaseLost: boolean;
  lease: Lease;
  /** The org quota slot (renewed by the lock service's watchdog while held). */
  quota?: LeaseHandle;
  /** Clears per-run timers (run deadline). */
  stopTimers: () => void;
  done: Promise<void>;
  /** Loop returned `suspended`: the wait descriptor plus any user abort that raced with suspension. */
  suspended?: { waitingFor: WaitingFor; abort?: RunAbortBy };
}

/** Job handler return value: `"ensure"` triggers a post-completion `ensureRun`. */
export type ProcessResult = "ensure" | undefined;

/**
 * Outcome of executing one run attempt:
 * - `broken`: orchestration itself threw and best-effort failure settlement ran. A post-run
 *   `ensureRun` still runs: if failure succeeded, the trigger message is consumed so only newer
 *   messages start a new run; if marking failed too, the run stays `running` with its job removed
 *   and `run-orphan-check` marks it failed (every new round requires a newer message, avoiding loops).
 */
export type ExecResult = "finished" | "interrupted" | "abandoned" | "broken" | "suspended";

/** Run row fields loaded at the start of job processing. */
export interface LoadedRunRow {
  id: string;
  status: string;
  agent_version: number;
  trigger_account_id: string;
  trigger_seq: string;
  automation_run_id: string | null;
  started_at: Date | null;
  waited_ms: string;
  budget_run_id: string | null;
  compact: boolean;
  compact_origin: CompactOrigin | null;
  idle_mode: IdleMode | null;
}

/** Minimal run fields needed when appending `run_started`. */
export type RunStartRow = Pick<
  LoadedRunRow,
  "id" | "agent_version" | "trigger_account_id" | "trigger_seq"
>;

/** Resolved agent conversation fields needed during run execution. */
export interface RunConversation {
  id: string;
  org_id: string;
  agent_id: string;
  kind: AgentConversationKind;
  subagent_depth: number;
  source: ConversationSource;
  account_id: string;
}

/** Agent conversation row loaded with its organization's settings JSON. */
export interface LoadedConversation extends RunConversation {
  settings: unknown;
}

/** Result of appending a run's `run_started` event under row locks. */
export interface AppendRunStartedResult {
  toSeq: number | undefined;
  agent: AgentDefinition;
  terminal?: true;
}

/** Completed run reasons reported to post-completion hints (title and prompt suggestions). */
export type CompletedKind = "completed" | "max_steps" | "max_duration" | "budget" | "max_output";
