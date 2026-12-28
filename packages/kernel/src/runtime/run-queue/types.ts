import type { Logger } from "@capybara-hq/plugin-sdk";
import type { EventLog } from "../../conversations/event-log.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { RunFinish } from "../run-finish.js";
import type { RunJobs } from "../run-jobs.js";

/**
 * What {@link RunQueue.ensureRun}'s transaction decided, for the steps after its commit, and the
 * `bg-wake` retry it runs for.
 */
export interface EnsureState {
  dispatchedSeq: number | null;
  dispatchedSwitch: boolean;
  dispatchedUnarchived: boolean;
  /** The queue paused in this transaction: the open pages hear it after the commit. */
  pausedNow: boolean;
  /** From the `bg-wake` job: how many times this window's wake fired early (0: none). */
  wakeRetry: number;
  /** An active idle compact run that pending input preempts: its stop is sent after the commit. */
  preempt: string | null;
  /** A queued idle compact run ended in this transaction: its finish is published after the commit. */
  superseded: { runId: string; toSeq: number } | null;
}

/** The fields of a conversation's active run that the orphan abort reads. */
export interface ActiveRunRow {
  id: string;
  status: string;
  trigger_seq: string;
  /**
   * A resume's job id, or a later run of the same trigger's `<runJobId>-<n>`; null: the trigger's
   * first run (`runJobId`).
   */
  job_id: string | null;
  /** 'idle' for an idle compact run (idle compaction spec §5.2: input preempts it). */
  compact_origin: "manual" | "idle" | null;
}

export interface EnsureRunDeps {
  eventLog: EventLog;
  jobs: RunJobs;
  finisher: Pick<RunFinish, "finishIn">;
  log: Pick<Logger, "error" | "warn">;
  config: KernelConfigService;
}

export interface CompactionDeps {
  jobs: RunJobs;
  log: Pick<Logger, "error" | "warn">;
}

export interface AbortRunDeps {
  jobs: RunJobs;
  finisher: Pick<RunFinish, "finishIn">;
  log: Pick<Logger, "error" | "warn">;
}
