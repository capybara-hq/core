import { join } from "node:path";
import {
  deviceExecTagTime,
  SANDBOX_TAG_RE,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { type HelperLauncher, hostHelperLauncher } from "../helper-launcher.js";
import { linuxReceiptPrefix } from "../linux-orphans.js";
import { digest } from "../operation-types.js";
import type { ManagedOutputSpool } from "../output-spool.js";
import {
  covered,
  type DrainReason,
  type Entry,
  HISTORY_LIMIT,
  type Live,
  type Spent,
  type StopResult,
  type SupervisorOptions,
  type SupervisorOwnership,
  spent,
} from "./types.js";

/** Shared mutable state and core ownership primitives for one supervisor instance. */
export class SupervisorState {
  history = new Map<string, Spent>();
  watermark = -1;
  entries = new Map<string, Entry>();
  live = new Map<string, Live>();
  // Stop ownership outlives worker completion until the cancellation attempt settles.
  cancellations = new Map<string, Promise<StopResult>>();
  faultOwners = new Map<string, Live>();
  controlWrites = new Map<string, Promise<void>>();
  dirtyControls = new Set<string>();
  outputReads = new Map<string, Set<Promise<unknown>>>();
  spools = new Map<string, ManagedOutputSpool>();
  queue: Promise<unknown> = Promise.resolve();
  reaping: Promise<void> = Promise.resolve();
  file: string;
  readonly receiptPrefix: string;
  rollbackFile: string;
  decisionFile: string;
  journalBlocked = false;
  verifiedJournal = JSON.stringify({ version: 1, entries: [] });
  now: () => number;
  /** The latest time this supervisor judged retention at: pruning and commits never go back. */
  judgedAt = 0;
  /** Why new admissions are refused ({@link DrainReason}); none: admitting. */
  readonly drains = new Set<DrainReason>();
  /** Set by {@link close}: a superseded supervisor never writes the shared journal again. */
  closed = false;
  readonly helpers: HelperLauncher;
  readonly outputDir: string;

  constructor(readonly options: SupervisorOptions) {
    this.now = options.now ?? Date.now;
    this.receiptPrefix = linuxReceiptPrefix(options.stateDir, options.deviceId);
    this.helpers = options.helpers ?? hostHelperLauncher(options.pythonPath ?? "/usr/bin/python3");
    this.outputDir = options.outputDir ?? options.stateDir;
    this.file = join(options.stateDir, `operation-journal-v9-${digest(options.deviceId)}.json`);
    this.rollbackFile = `${this.file}.rollback`;
    this.decisionFile = `${this.file}.decision`;
  }

  get draining(): boolean {
    return this.closed || this.drains.size > 0;
  }

  serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => {});
    return next;
  }

  judge(): number {
    this.judgedAt = Math.max(this.judgedAt, this.now());
    return this.judgedAt;
  }

  remember(tag: string, record: Spent): void {
    this.history.set(tag, record);
    if (this.history.size > HISTORY_LIMIT) {
      const oldest = this.history.keys().next().value as string;
      const issued = deviceExecTagTime(oldest);
      if (issued === null) throw Error("Cannot retire a command without an issue time");
      this.watermark = Math.max(this.watermark, issued);
      this.history.delete(oldest);
    }
  }

  tailFile(tag: string): string {
    return join(this.options.stateDir, `operation-tail-${digest([this.options.deviceId, tag])}`);
  }

  controlFile(entry: Entry): string {
    return join(this.options.stateDir, `operation-control-${digest(entry.tag)}.json`);
  }

  validate(tag: string): Entry | undefined {
    if (typeof tag !== "string" || !SANDBOX_TAG_RE.test(tag))
      throw new SandboxScopeDeniedError("Invalid command tag");
    return this.entries.get(tag);
  }

  /** A retry may recover a prior start only for the same input. */
  priorStart(tag: string, hash: string): string | undefined {
    const entry = this.validate(tag);
    const record = entry ? spent(entry) : this.history.get(tag);
    if (record && record.hash !== hash)
      throw new SandboxOperationOutcomeUnknownError(
        "Command tag already used with different input",
      );
    return record?.startedAt ?? undefined;
  }

  checkWatermark(tag: string): void {
    if (covered(tag, this.watermark))
      throw new SandboxOperationOutcomeUnknownError("Command tag is too old to start");
  }

  has(tag: string): boolean {
    return this.entries.has(tag) || this.history.has(tag);
  }

  owns(id: string): boolean {
    return this.live.has(id) || this.faultOwners.has(id) || this.cancellations.has(id);
  }

  /** An entry (not owned by this process) whose work can have no effect any more. */
  settledEntry(e: Entry): boolean {
    return (
      e.state === "completed" ||
      e.stop?.outcome === "stopped" ||
      e.stop?.outcome === "already-exited" ||
      this.expiredWithoutWork(e)
    );
  }

  expiredWithoutWork(e: Entry): boolean {
    // A restart cannot prove the outcome of a recent, unacknowledged launch.
    return (
      !this.journalBlocked &&
      e.state === "unknown" &&
      e.identity === undefined &&
      (e.revoked || (e.retainUntilMs <= this.now() && (!e.output || e.output.cleaned === true)))
    );
  }

  liveEnded(tag: string): void {
    try {
      this.options.onLiveEnded?.(tag);
    } catch {
      // an observer never affects the supervisor
    }
  }

  notifyOwned(): void {
    this.options.onLiveChanged?.(
      this.live.size > 0 ||
        this.faultOwners.size > 0 ||
        this.cancellations.size > 0 ||
        this.dirtyControls.size > 0,
    );
  }

  ownership(): SupervisorOwnership {
    let reads = 0;
    for (const readers of this.outputReads.values()) reads += readers.size;
    return {
      workers: new Set([...this.live.keys(), ...this.faultOwners.keys()]).size,
      cancellations: this.cancellations.size,
      collectors: this.spools.size + reads,
      persistence: this.controlWrites.size + this.dirtyControls.size,
    };
  }

  beginDrain(reason: DrainReason = "drain"): void {
    this.drains.add(reason);
  }

  endDrain(reason: "stop" | "suspend" = "stop"): void {
    this.drains.delete(reason);
  }

  /** A lost worker still carrying a launch identity cannot be counted as stopped. */
  unsettled(): number {
    let count = 0;
    for (const e of this.entries.values()) if (this.owns(e.tag) || !this.settledEntry(e)) count++;
    return count;
  }
}
