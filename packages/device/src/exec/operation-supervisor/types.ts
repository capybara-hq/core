import { deviceExecTagTime, type ExecResult, type ExecWriteMerge } from "@capybara-hq/plugin-sdk";
import type { HelperLauncher } from "../helper-launcher.js";
import type { OrphanProcesses } from "../mac-orphans.js";
import type {
  MacWorkerHandle,
  MacWorkerRequest,
  TrustedLaunchIdentity,
} from "../operation-worker.js";
import type { OutputLocator } from "../output-spool.js";

export type StopResult = (
  | { outcome: "stopped" | "lost" | "cancel-pending" }
  | { outcome: "already-exited"; exitCode: number | null; timedOut: boolean }
) &
  ExecWriteMerge;

export interface EntryOutput {
  locator: OutputLocator;
  state: "collecting" | "complete" | "fault" | "uncertain";
  unavailable?: boolean;
  interruptedCancellation: boolean;
  expired?: boolean;
  cleaned?: boolean;
}

export interface Entry {
  machineId?: string;
  bootId?: string;
  outside?: boolean;
  outsideBinding?: string;
  startedAt?: string;
  background?: boolean;
  tailBytes?: number;
  tailFailed?: boolean;
  truncated?: boolean;

  tag: string;
  admitBeforeMs: number;
  hash: string;
  retainUntilMs: number;
  state: "consumed" | "running" | "completed" | "unknown";
  revoked: boolean;
  identity?: TrustedLaunchIdentity;
  result?: ExecResult;
  stop?: StopResult;
  output?: EntryOutput;
}

export interface Live {
  worker?: MacWorkerHandle;
  /** Publish the bounded protocol tail in the same journal commit as the managed prefix. */
  checkpointTail?: () => void;
  controller: AbortController;
  completion: Promise<ExecResult>;
  finished?: Promise<void>;
}

export interface SupervisorOptions {
  machineId?: () => string | undefined;
  stateDir: string;
  deviceId: string;
  now?: () => number;
  start?: (request: MacWorkerRequest, signal: AbortSignal) => Promise<MacWorkerHandle>;
  onLiveChanged?: (live: boolean) => void;
  /**
   * Called once each live worker (an exec, or a background task long after its start answered)
   * is gone: completed, killed or failed to launch. Never throws into the supervisor.
   */
  onLiveEnded?: (tag: string) => void;
  pythonPath?: string;
  /** How the output helpers run (default: `pythonPath`, or `/usr/bin/python3`, on the host). */
  helpers?: HelperLauncher;
  /** The private directory retained output spools live in (default: `stateDir`). */
  outputDir?: string;
  outputBarrier?: (name: string) => Promise<void>;
  beforePersist?: () => void;
  onDiagnostic?: (message: string) => void;
  /** Linux: true only for launches whose detached session can no longer run. */
  linuxSessionsGone?: (identities: readonly TrustedLaunchIdentity[]) => Promise<boolean[]>;
  /**
   * macOS process table. Without a platform proof, an unknown entry with
   * a launch identity stays an obligation.
   */
  orphans?: OrphanProcesses;
}

// The watermark is inclusive. An evicted tag and all missing tags issued in the
// same millisecond stay unstartable, even when the local clock moves backwards.
export const HISTORY_LIMIT = 4096;

/** How long a settled entry outlives its retention before the journal drops it. */
export const PRUNE_AFTER_RETENTION_MS = 60 * 60 * 1000;

export interface Spent {
  hash: string;
  startedAt: string | null;
}

export interface JournalTransaction {
  id: string;
  revision: number;
  predecessor: string;
  deviceId: string;
  /** When the commit was made (never earlier than a previous one): what pruning was judged at. */
  at?: number;
}

export interface Journal {
  version: 1;
  transaction?: JournalTransaction;
  entries: Entry[];
  history?: [string, Spent][];
  watermark?: number;
}

export interface Decision {
  version: 1;
  transaction: JournalTransaction;
  candidate: string;
  predecessor: string;
  outputs: {
    tag: string;
    locator: OutputLocator;
    state: EntryOutput["state"];
  }[];
}

export class JournalCommitUncertainError extends Error {}

/** What a supervisor still owns: work that a drain must see settle before it disconnects. */
export interface SupervisorOwnership {
  /** Live workers, including acknowledged background tasks whose start RPC already answered. */
  workers: number;
  /** Exact cancellations whose attempt has not settled. */
  cancellations: number;
  /** Output collectors (spools) still open, and output reads in flight. */
  collectors: number;
  /** Deferred control/journal persistence not yet written. */
  persistence: number;
}

/** Why a supervisor refuses new admissions (see {@link MacOperationSupervisor.beginDrain}). */
export type DrainReason = "drain" | "stop" | "suspend";

/** A drain gave up before everything it owns settled; the supervisor stays draining. */
export class DrainPendingError extends Error {
  override name = "DrainPendingError";
  constructor(readonly pending: SupervisorOwnership) {
    super("The device still owns running work; it stays draining and is not reusable");
  }
}

/**
 * What a completed command's writes became on the machine (Linux: the overlay merge's dropped and
 * conflicting paths and a failed merge; a command killed by a stop is merged too), so the
 * deployment can tell the model, as it does for an exec's result. Fields the result lacks stay
 * absent; a result that is no command's reports nothing.
 */
export function mergeOf(r: Entry["result"]): ExecWriteMerge {
  if (!r || !("exitCode" in r)) return {};
  return {
    ...(r.dropped !== undefined && { dropped: r.dropped }),
    ...(r.droppedCount !== undefined && { droppedCount: r.droppedCount }),
    ...(r.conflicts !== undefined && { conflicts: r.conflicts }),
    ...(r.conflictCount !== undefined && { conflictCount: r.conflictCount }),
    ...(r.mergeError !== undefined && { mergeError: r.mergeError }),
  };
}

/** A completed command's exit as its background status and already-exited stop report it. */
export function exitOf(r: ExecResult): {
  exitCode: number | null;
  timedOut: boolean;
} & ExecWriteMerge {
  return { exitCode: r.exitCode, timedOut: r.timedOut, ...mergeOf(r) };
}

/**
 * Whether the journal may drop `entry` at `at`: settled for good (completed, or unknown with no
 * launch identity, so no lost process can still run it), no cancellation owed (a revoked entry
 * that never launched owes none: nothing of it can run), no output left to clean, and
 * {@link PRUNE_AFTER_RETENTION_MS} past its retention. The tag stays spent in the compact
 * history for this device, including the original start time of a background command.
 */
export function prunable(entry: Entry, at: number): boolean {
  return (
    (entry.state === "completed" || (entry.state === "unknown" && entry.identity === undefined)) &&
    (entry.stop?.outcome !== "cancel-pending" || (entry.revoked && entry.identity === undefined)) &&
    (entry.output === undefined || entry.output.cleaned === true) &&
    entry.admitBeforeMs <= at &&
    entry.retainUntilMs + PRUNE_AFTER_RETENTION_MS <= at
  );
}

export function spent(entry: Entry): Spent {
  return { hash: entry.hash, startedAt: entry.background ? (entry.startedAt ?? null) : null };
}

export function covered(tag: string, watermark: number): boolean {
  const time = deviceExecTagTime(tag);
  return time !== null && time <= watermark;
}

export function outputEvidence(journal: Journal): Decision["outputs"] {
  return journal.entries.flatMap((entry) =>
    entry.output
      ? [{ tag: entry.tag, locator: entry.output.locator, state: entry.output.state }]
      : [],
  );
}
