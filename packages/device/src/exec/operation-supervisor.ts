import {
  type ExecResult,
  type ExecStatus,
  type ExecTail,
  SandboxOperationOutcomeUnknownError,
  SandboxWorkUnsettledError,
} from "@capybara-hq/plugin-sdk";
import {
  killOperations,
  reconcileOperations,
  settleAllOwned,
  stopOperation,
  stopOutsideOperations,
  stopOwnedOperations,
  validateKillTags,
  waitSettled,
} from "./operation-supervisor/cancellation.js";
import { collectDebtExits, recoverJournal } from "./operation-supervisor/journal.js";
import { executeOperation, startBackgroundOperation } from "./operation-supervisor/launch.js";
import { settleOrphans } from "./operation-supervisor/orphans.js";
import {
  expireOperationOutput,
  readOperationOutput,
  readOperationTail,
} from "./operation-supervisor/output.js";
import { SupervisorState } from "./operation-supervisor/state.js";
import {
  covered,
  DrainPendingError,
  type DrainReason,
  mergeOf,
  type StopResult,
  type SupervisorOptions,
  type SupervisorOwnership,
} from "./operation-supervisor/types.js";
import type { MacWorkerRequest } from "./operation-worker.js";

export {
  DrainPendingError,
  type DrainReason,
  type StopResult,
  type SupervisorOptions,
  type SupervisorOwnership,
};

/** One owner process per device. A restarted process never reuses recorded PIDs. */
export class MacOperationSupervisor {
  private readonly state: SupervisorState;

  constructor(options: SupervisorOptions) {
    this.state = new SupervisorState(options);
    recoverJournal(this.state);
    // work an earlier program run left behind settles as soon as its processes are proven gone
    void settleOrphans(this.state);
  }

  /** A retry may recover a prior start only for the same input. */
  priorStart(tag: string, hash: string): string | undefined {
    return this.state.priorStart(tag, hash);
  }

  checkWatermark(tag: string): void {
    this.state.checkWatermark(tag);
  }

  ownsWorker(tag: string): boolean {
    return this.state.owns(tag);
  }

  has(tag: string): boolean {
    return this.state.has(tag);
  }

  execute(request: MacWorkerRequest, hash: string, signal: AbortSignal): Promise<ExecResult> {
    return executeOperation(this.state, request, hash, signal);
  }

  start(
    request: MacWorkerRequest,
    hash: string,
    retainUntilMs: number,
    signal: AbortSignal,
  ): Promise<string> {
    return startBackgroundOperation(this.state, request, hash, retainUntilMs, signal);
  }

  readOutput(
    tag: string,
    opts: { offset: number; maxBytes: number; signal: AbortSignal },
  ): Promise<
    | { data: Uint8Array; offset: number; nextOffset: number; totalBytes: number }
    | { unavailable: "lost" | "expired" }
  > {
    return readOperationOutput(this.state, tag, opts);
  }

  expireOutput(tag: string): Promise<void> {
    return expireOperationOutput(this.state, tag);
  }

  stopOutside(signal: AbortSignal, current?: string): Promise<void> {
    return stopOutsideOperations(this.state, signal, current);
  }

  ownership(): SupervisorOwnership {
    return this.state.ownership();
  }

  /**
   * Starts a drain: no new admission while it lasts. `drain` (the owner's or the deployment's
   * drain) lasts for this supervisor's life. Transport stop and instance suspend are independent,
   * so a reconnect may clear the former while the latter still prevents launches.
   */
  beginDrain(reason: DrainReason = "drain"): void {
    this.state.beginDrain(reason);
  }

  /**
   * Ends a drain that the deployment's stop began when the program goes on serving (the provider
   * was turned off and the program reconnects): new admissions are taken again. A closed
   * supervisor stays closed.
   */
  endDrain(reason: "stop" | "suspend" = "stop"): void {
    this.state.endDrain(reason);
  }

  get isDraining(): boolean {
    return this.state.draining;
  }

  /**
   * Gives the journal up for good (B4: one supervisor per journal). Only after everything owned
   * settled; the caller then builds the successor from the journal on disk.
   */
  close(): void {
    const o = this.ownership();
    if (o.workers + o.cancellations + o.collectors + o.persistence > 0)
      throw new SandboxWorkUnsettledError("The supervisor still owns work; settle it first");
    this.state.closed = true;
  }

  get isClosed(): boolean {
    return this.state.closed;
  }

  /** A lost worker still carrying a launch identity cannot be counted as stopped. */
  unsettled(): number {
    return this.state.unsettled();
  }

  // A watermark, an expired reservation or an unknown outcome cannot prove exit.
  debtExits(machineId: string): Promise<Set<string>> {
    return collectDebtExits(this.state, machineId);
  }

  /**
   * Settles unknown entries whose recorded launch identity no process of this run owns: work of an
   * earlier device process (it crashed or restarted while the work ran) and workers of this one
   * that failed after their launch. macOS reaps proven leaders and their groups.
   * Linux requires proof from a dedicated child subreaper or a later boot. Anything
   * unprovable stays an obligation. Passes serialize and never reject.
   */
  settleOrphans(): Promise<void> {
    return settleOrphans(this.state);
  }

  /**
   * Waits until nothing is owned: acknowledged workers (whatever happened to their start RPC),
   * collectors, pending exact cancellations and deferred persistence. Status, reads, tails, stops
   * and reconciliation keep working meanwhile. When `signal` aborts first it throws
   * {@link DrainPendingError} with what is still owned; it never declares a drain from an empty
   * request table. A control write that keeps failing stays owned (dirty) until it succeeds.
   */
  settle(signal: AbortSignal): Promise<void> {
    return settleAllOwned(this.state, signal, () => this.ownership());
  }

  settled(id: string): Promise<void> {
    return waitSettled(this.state, id);
  }

  async status(tag: string, signal: AbortSignal): Promise<ExecStatus> {
    signal.throwIfAborted();
    const e = this.state.validate(tag);
    if (!e) {
      if (this.state.history.has(tag)) return { state: "exited", exitCode: null };
      if (this.state.journalBlocked)
        throw new SandboxOperationOutcomeUnknownError("Command journal is uncertain");
      return { state: covered(tag, this.state.watermark) ? "too_old" : "unknown" };
    }
    if (e.state === "completed" && e.result)
      return {
        state: "exited",
        exitCode: e.stop?.outcome === "stopped" ? null : e.result.exitCode,
        ...(e.stop?.outcome !== "stopped" && e.result.timedOut && e.result.exitCode === null
          ? { timedOut: true as const }
          : {}),
        ...mergeOf(e.result),
        ...(e.result.network && { network: e.result.network }),
      };
    if (this.state.owns(tag)) return { state: "running" };
    if (this.state.settledEntry(e)) return { state: "exited", exitCode: null };
    throw new SandboxOperationOutcomeUnknownError("The command may still be running");
  }

  tail(
    tag: string,
    opts: { fromByte: number; maxBytes: number; signal: AbortSignal },
  ): Promise<ExecTail> {
    return readOperationTail(this.state, tag, opts);
  }

  validateKill(tags: string[]): void {
    validateKillTags(this.state, tags);
  }

  kill(tags: string[], signal: AbortSignal): Promise<{ killed: string[]; stopped: string[] }> {
    return killOperations(this.state, tags, signal);
  }

  stop(tag: string, opts: { graceMs: number; signal: AbortSignal }): Promise<StopResult> {
    return stopOperation(this.state, tag, opts);
  }

  /**
   * Exact-stops every operation this supervisor owns live (a live or faulted worker), each by its
   * recorded tag, never a PID or marker scan; `backgroundOnly` limits it to live background tasks.
   * Resolves with each outcome once its attempt settled or `signal` aborted: an attempt that has
   * not settled by then reports `cancel-pending` and stays owned (and journaled as pending).
   */
  stopOwned(opts: {
    backgroundOnly: boolean;
    graceMs: number;
    signal: AbortSignal;
  }): Promise<{ tag: string; result: StopResult }[]> {
    return stopOwnedOperations(this.state, opts);
  }

  reconcile(signal: AbortSignal): Promise<void> {
    return reconcileOperations(this.state, signal);
  }
}
