import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  CLOCK_SKEW_MS,
  deviceExecTagTime,
  type ExecResult,
  type ExecStatus,
  type ExecTail,
  type ExecWriteMerge,
  SANDBOX_TAG_RE,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
  SandboxWorkUnsettledError,
} from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../boot-id.js";
import { remaining as budgetLeft, type InstalledDeadline } from "../deadlines.js";
import { appendCommandTail, readCommandTail } from "./command-tail.js";
import { type HelperLauncher, hostHelperLauncher } from "./helper-launcher.js";
import { discardLinuxReceipt, linuxReceiptPrefix, sweepLinuxReceipts } from "./linux-orphans.js";
import { type OrphanProcesses, reapOrphans } from "./mac-orphans.js";
import { digest, SandboxRuntimeError } from "./operation-types.js";
import {
  type MacWorkerHandle,
  type MacWorkerRequest,
  startMacOperationWorker,
  type TrustedLaunchIdentity,
} from "./operation-worker.js";
import {
  finalizeRecoveredOutput,
  ManagedOutputSpool,
  type OutputLocator,
  validateOutputRange,
} from "./output-spool.js";
import { timed } from "./transfer-timing.js";

export type StopResult = (
  | { outcome: "stopped" | "lost" | "cancel-pending" }
  | { outcome: "already-exited"; exitCode: number | null; timedOut: boolean }
) &
  ExecWriteMerge;
interface Entry {
  machineId?: string;
  bootId?: string;
  grant?: InstalledDeadline;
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
  output?: {
    locator: OutputLocator;
    state: "collecting" | "complete" | "fault" | "uncertain";
    unavailable?: boolean;
    interruptedCancellation: boolean;
    expired?: boolean;
    cleaned?: boolean;
  };
}
/**
 * What a completed command's writes became on the machine (Linux: the overlay merge's dropped and
 * conflicting paths and a failed merge; a command killed by a stop is merged too), so the
 * deployment can tell the model, as it does for an exec's result. Fields the result lacks stay
 * absent; a result that is no command's reports nothing.
 */
function mergeOf(r: Entry["result"]): ExecWriteMerge {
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
function exitOf(r: ExecResult): {
  exitCode: number | null;
  timedOut: boolean;
} & ExecWriteMerge {
  return { exitCode: r.exitCode, timedOut: r.timedOut, ...mergeOf(r) };
}
/** How long a settled entry outlives its retention before the journal drops it. */
const PRUNE_AFTER_RETENTION_MS = 60 * 60 * 1000;
/**
 * Whether the journal may drop `entry` at `at`: settled for good (completed, or unknown with no
 * launch identity, so no lost process can still run it), no cancellation owed (a revoked entry
 * that never launched owes none: nothing of it can run), no output left to clean, and
 * {@link PRUNE_AFTER_RETENTION_MS} past its retention. The tag stays spent in the compact
 * history for this device, including the original start time of a background command.
 */
function prunable(entry: Entry, at: number): boolean {
  return (
    (entry.state === "completed" || (entry.state === "unknown" && entry.identity === undefined)) &&
    (entry.stop?.outcome !== "cancel-pending" || (entry.revoked && entry.identity === undefined)) &&
    (entry.output === undefined || entry.output.cleaned === true) &&
    entry.admitBeforeMs <= at &&
    entry.retainUntilMs + PRUNE_AFTER_RETENTION_MS <= at
  );
}
interface Live {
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
const HISTORY_LIMIT = 4096;
interface Spent {
  hash: string;
  startedAt: string | null;
}
function spent(entry: Entry): Spent {
  return { hash: entry.hash, startedAt: entry.background ? (entry.startedAt ?? null) : null };
}
function covered(tag: string, watermark: number): boolean {
  const time = deviceExecTagTime(tag);
  return time !== null && time <= watermark;
}
interface Journal {
  version: 1;
  transaction?: {
    id: string;
    revision: number;
    predecessor: string;
    deviceId: string;
    /** When the commit was made (never earlier than a previous one): what pruning was judged at. */
    at?: number;
  };
  entries: Entry[];
  history?: [string, Spent][];
  watermark?: number;
}
interface Decision {
  version: 1;
  transaction: NonNullable<Journal["transaction"]>;
  candidate: string;
  predecessor: string;
  outputs: {
    tag: string;
    locator: OutputLocator;
    state: NonNullable<Entry["output"]>["state"];
  }[];
}
class JournalCommitUncertainError extends Error {}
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
function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function writeSynced(path: string, text: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function parseJournal(text: string): Journal {
  const raw = JSON.parse(text) as Journal;
  if (raw.version !== 1 || !Array.isArray(raw.entries))
    throw Error("Unsupported operation journal");
  const ids = new Set<string>();
  for (const entry of raw.entries) {
    if (
      typeof entry.tag !== "string" ||
      !SANDBOX_TAG_RE.test(entry.tag) ||
      (entry.state === "running" && !entry.identity) ||
      (entry.tailBytes !== undefined &&
        (!Number.isSafeInteger(entry.tailBytes) ||
          entry.tailBytes < 0 ||
          entry.tailBytes > 16 * 1024 * 1024)) ||
      (entry.output && entry.output.locator.tag !== entry.tag)
    )
      throw Error("Invalid command tag or output length in journal");
    if (ids.has(entry.tag)) throw Error("Conflicting operation journal");
    ids.add(entry.tag);
  }
  if (
    (raw.history?.length ?? 0) > HISTORY_LIMIT ||
    (raw.watermark !== undefined &&
      (!Number.isSafeInteger(raw.watermark) || raw.watermark < -1 || raw.watermark >= 2 ** 48))
  )
    throw Error("Invalid command history watermark");
  for (const [tag, record] of raw.history ?? []) {
    if (
      typeof tag !== "string" ||
      !SANDBOX_TAG_RE.test(tag) ||
      ids.has(tag) ||
      typeof record?.hash !== "string" ||
      (record.startedAt !== null && typeof record.startedAt !== "string")
    )
      throw Error("Invalid command history");
    ids.add(tag);
  }
  return raw;
}
function outputEvidence(journal: Journal): Decision["outputs"] {
  return journal.entries.flatMap((entry) =>
    entry.output
      ? [{ tag: entry.tag, locator: entry.output.locator, state: entry.output.state }]
      : [],
  );
}
/** One owner process per device. A restarted process never reuses recorded PIDs. */
export class MacOperationSupervisor {
  private history = new Map<string, Spent>();
  private watermark = -1;
  private entries = new Map<string, Entry>();
  private live = new Map<string, Live>();
  // Stop ownership outlives worker completion until the cancellation attempt settles.
  private cancellations = new Map<string, Promise<StopResult>>();
  private faultOwners = new Map<string, Live>();
  private controlWrites = new Map<string, Promise<void>>();
  private dirtyControls = new Set<string>();
  private outputReads = new Map<string, Set<Promise<unknown>>>();
  private spools = new Map<string, ManagedOutputSpool>();
  private queue: Promise<unknown> = Promise.resolve();
  private file: string;
  private readonly receiptPrefix: string;
  private rollbackFile: string;
  private decisionFile: string;
  private journalBlocked = false;
  private verifiedJournal = JSON.stringify({ version: 1, entries: [] });
  private now: () => number;
  /** The latest time this supervisor judged retention at: pruning and commits never go back. */
  private judgedAt = 0;
  /** Why new admissions are refused ({@link DrainReason}); none: admitting. */
  private readonly drains = new Set<DrainReason>();
  private get draining(): boolean {
    return this.closed || this.drains.size > 0;
  }
  /** Set by {@link close}: a superseded supervisor never writes the shared journal again. */
  private closed = false;
  private readonly helpers: HelperLauncher;
  private readonly outputDir: string;
  constructor(private readonly options: SupervisorOptions) {
    this.now = options.now ?? Date.now;
    this.receiptPrefix = linuxReceiptPrefix(options.stateDir, options.deviceId);
    this.helpers = options.helpers ?? hostHelperLauncher(options.pythonPath ?? "/usr/bin/python3");
    this.outputDir = options.outputDir ?? options.stateDir;
    const previous = join(options.stateDir, `operation-journal-${digest(options.deviceId)}.json`);
    if (["", ".rollback", ".decision"].some((suffix) => existsSync(previous + suffix)))
      (options.onDiagnostic ?? console.error)(
        `A previous device protocol journal exists at ${previous}. Check for commands left running by the old program. Its state was not read or removed.`,
      );
    this.file = join(options.stateDir, `operation-journal-v9-${digest(options.deviceId)}.json`);
    this.rollbackFile = `${this.file}.rollback`;
    this.decisionFile = `${this.file}.decision`;
    const predecessor = existsSync(this.rollbackFile)
      ? readFileSync(this.rollbackFile, "utf8")
      : this.verifiedJournal;
    let selected = predecessor;
    let uncertain: Journal | undefined;
    if (existsSync(this.file) && !existsSync(this.rollbackFile))
      throw Error("Operation journal predecessor is missing");
    if (existsSync(this.decisionFile) && !existsSync(this.file)) this.journalBlocked = true;
    if (existsSync(this.file)) {
      const candidate = readFileSync(this.file, "utf8");
      // An identical checkpoint is itself the durable floor, including a previous ACK.
      if (candidate === predecessor) selected = candidate;
      else if (existsSync(this.decisionFile)) {
        try {
          const next = parseJournal(candidate),
            prior = parseJournal(predecessor);
          uncertain = next;
          const decision = JSON.parse(readFileSync(this.decisionFile, "utf8")) as Decision;
          const tx = next.transaction;
          if (
            !tx ||
            tx.deviceId !== options.deviceId ||
            decision.version !== 1 ||
            JSON.stringify(decision.transaction) !== JSON.stringify(tx) ||
            decision.candidate !== digest(candidate) ||
            decision.predecessor !== digest(predecessor) ||
            tx.predecessor !== decision.predecessor ||
            tx.revision !== (prior.transaction?.revision ?? 0) + 1 ||
            JSON.stringify(decision.outputs) !== JSON.stringify(outputEvidence(next))
          )
            throw Error("Invalid operation commit evidence");
          this.validateSuccessor(prior, next);
          for (const entry of next.entries) {
            const old = prior.entries.find((e) => e.tag === entry.tag);
            if (
              entry.output &&
              !entry.output.expired &&
              JSON.stringify(old?.output) !== JSON.stringify(entry.output)
            )
              finalizeRecoveredOutput(this.outputDir, this.helpers, entry.output.locator);
          }
          // Readable decision bytes are not proof of the former syscall's outcome. Validate
          // and finalize all evidence anew before exposing the successor after restart.
          syncPath(this.file);
          syncPath(this.decisionFile);
          syncPath(options.stateDir);
          selected = candidate;
          uncertain = undefined;
        } catch {
          this.journalBlocked = true;
          // Never report a shorter successful snapshot if C could have been acknowledged.
        }
      }
    }
    this.verifiedJournal = selected;
    const raw = parseJournal(selected);
    this.history = new Map(raw.history);
    this.watermark = raw.watermark ?? -1;
    if (this.journalBlocked && !uncertain) {
      for (const entry of raw.entries) {
        entry.state = "unknown";
        delete entry.result;
        if (entry.output) entry.output.unavailable = true;
      }
    }
    if (uncertain) {
      for (const candidate of uncertain.entries) {
        const old = raw.entries.find((e) => e.tag === candidate.tag);
        if (JSON.stringify(old) === JSON.stringify(candidate)) continue;
        if (old) {
          old.state = "unknown";
          delete old.result;
          if (old.output) old.output.unavailable = true;
        }
        // Preserve possibly consumed identities without treating a candidate as a commit.
        if (!old) {
          const tombstone: Entry = { ...candidate, state: "unknown", revoked: true };
          delete tombstone.result;
          if (candidate.output)
            tombstone.output = {
              ...candidate.output,
              state: "uncertain",
              unavailable: true,
              interruptedCancellation: true,
            };
          raw.entries.push(tombstone);
        }
      }
    }
    for (const e of raw.entries) {
      this.recoverControl(e);
      if (e.state === "running" || e.state === "consumed") e.state = "unknown";
      if (
        e.output &&
        e.output.state !== "complete" &&
        e.output.interruptedCancellation &&
        e.stop?.outcome !== "stopped"
      )
        e.stop = { outcome: "cancel-pending" };
      this.entries.set(e.tag, e);
    }
    if (process.platform === "linux" && !this.journalBlocked) {
      sweepLinuxReceipts(
        options.stateDir,
        options.deviceId,
        new Set(
          raw.entries.flatMap((entry) =>
            entry.identity && !this.settledEntry(entry) ? [entry.identity.token] : [],
          ),
        ),
      );
    }
    // work an earlier program run left behind settles as soon as its processes are proven gone
    void this.settleOrphans();
  }
  private validateSuccessor(prior: Journal, next: Journal): void {
    const watermark = next.watermark ?? -1;
    if (watermark < (prior.watermark ?? -1)) throw Error("Commit would regress the tag watermark");
    const history = new Map(next.history);
    const retained = (tag: string, old: Spent) => {
      const current = history.get(tag);
      return current
        ? current.hash === old.hash && current.startedAt === old.startedAt
        : covered(tag, watermark);
    };
    const spentBefore = new Map(prior.history);
    for (const [tag, old] of spentBefore)
      if (!retained(tag, old)) throw Error("Commit would lose a command tag");
    const previous = new Set(prior.entries.map((e) => e.tag));
    for (const e of next.entries)
      if (!previous.has(e.tag) && (spentBefore.has(e.tag) || covered(e.tag, prior.watermark ?? -1)))
        throw Error("Commit would reuse a spent command tag");
    const entries = new Map(next.entries.map((e) => [e.tag, e]));
    for (const old of prior.entries) {
      const entry = entries.get(old.tag);
      // a settled entry the successor pruned (judged at the successor's own commit time)
      const at = next.transaction?.at;
      if (!entry && at !== undefined && prunable(old, at) && retained(old.tag, spent(old)))
        continue;
      if (
        !entry ||
        entry.tag !== old.tag ||
        entry.hash !== old.hash ||
        entry.machineId !== old.machineId ||
        entry.bootId !== old.bootId ||
        ((entry.tailBytes ?? 0) < (old.tailBytes ?? 0) &&
          (at === undefined || old.retainUntilMs > at)) ||
        (old.revoked && !entry.revoked) ||
        (old.tailFailed && !entry.tailFailed) ||
        (old.stop?.outcome === "stopped" && entry.stop?.outcome !== "stopped")
      )
        throw Error("Commit would regress an operation tombstone");
      if (old.output) {
        const output = entry.output;
        if (
          !output ||
          output.locator.committed < old.output.locator.committed ||
          JSON.stringify({ ...output.locator, committed: 0 }) !==
            JSON.stringify({ ...old.output.locator, committed: 0 }) ||
          (old.output.state === "fault" && output.state !== "fault") ||
          (old.output.state === "complete" &&
            output.state !== "complete" &&
            output.state !== "fault") ||
          (old.output.expired && !output.expired) ||
          (old.output.cleaned && !output.cleaned)
        )
          throw Error("Commit would regress retained output");
      }
    }
  }
  private tailFile(tag: string): string {
    return join(this.options.stateDir, `operation-tail-${digest([this.options.deviceId, tag])}`);
  }
  private controlFile(entry: Entry): string {
    return join(this.options.stateDir, `operation-control-${digest(entry.tag)}.json`);
  }
  private recoverControl(entry: Entry): void {
    const file = this.controlFile(entry);
    if (!existsSync(file)) return;
    try {
      const control = JSON.parse(readFileSync(file, "utf8"));
      if (
        control.version !== 1 ||
        control.tag !== entry.tag ||
        control.revoked !== true ||
        typeof control.fault !== "boolean" ||
        !["stopped", "cancel-pending"].includes(control.stop)
      )
        throw Error("Invalid operation control");
      syncPath(file);
      syncPath(this.options.stateDir);
      entry.revoked = true;
      entry.stop = {
        outcome:
          entry.stop?.outcome === "stopped" || control.stop === "stopped"
            ? "stopped"
            : "cancel-pending",
      };
      if (control.fault && entry.output) {
        entry.output.state = "fault";
        entry.state = "unknown";
        delete entry.result;
      }
      if (entry.output) entry.output.interruptedCancellation = entry.stop?.outcome !== "stopped";
    } catch {
      this.journalBlocked = true;
      entry.revoked = true;
      entry.state = "unknown";
      delete entry.result;
      if (entry.stop?.outcome !== "stopped") entry.stop = { outcome: "cancel-pending" };
      if (entry.output) {
        if (entry.output.state !== "fault") entry.output.state = "uncertain";
        entry.output.interruptedCancellation = entry.stop?.outcome !== "stopped";
      }
    }
  }
  private persistControl(entry: Entry): void {
    this.options.beforePersist?.();
    const file = this.controlFile(entry),
      temporary = `${file}.${randomUUID()}.candidate`;
    let fault = entry.output?.state === "fault",
      stopped = entry.stop?.outcome === "stopped";
    if (existsSync(file)) {
      const prior = JSON.parse(readFileSync(file, "utf8"));
      if (prior.tag !== entry.tag) throw Error("Control reference mismatch");
      fault ||= prior.fault === true;
      stopped ||= prior.stop === "stopped";
    }
    try {
      writeSynced(
        temporary,
        JSON.stringify({
          version: 1,
          tag: entry.tag,
          revoked: true,
          fault,
          stop: stopped ? "stopped" : "cancel-pending",
        }),
      );
      renameSync(temporary, file);
      syncPath(file);
      syncPath(this.options.stateDir);
    } finally {
      try {
        rmSync(temporary, { force: true });
      } catch {}
    }
  }
  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => {});
    return next;
  }
  private persist(): void {
    timed("supervisor", "journal", () => this.persistNow());
  }
  private persistNow(): void {
    if (this.closed)
      throw new SandboxRuntimeError("This instance was closed; reconnect before retrying");
    if (this.journalBlocked)
      throw Error("Operation journal requires recovery after uncertain commit");
    this.options.beforePersist?.();
    const prior = parseJournal(this.verifiedJournal);
    const transaction = {
      id: randomUUID(),
      revision: (prior.transaction?.revision ?? 0) + 1,
      predecessor: digest(this.verifiedJournal),
      deviceId: this.options.deviceId,
      at: this.judge(),
    };
    const journal: Journal = {
      version: 1,
      transaction,
      entries: [...this.entries.values()],
      history: [...this.history],
      watermark: this.watermark,
    };
    const text = JSON.stringify(journal);
    if (Buffer.byteLength(text) > 64 * 1024 * 1024)
      throw Error("Operation journal capacity exhausted");
    mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    const candidate = `${this.file}.${transaction.id}.candidate`;
    const rollbackCandidate = `${this.rollbackFile}.${transaction.id}.candidate`;
    const decisionCandidate = `${this.decisionFile}.${transaction.id}.candidate`;
    let deciding = false;
    try {
      // Advance the durable floor before touching C. Keep the old decision until the floor
      // is synced: a crash here must still retain the previous acknowledged successor.
      writeSynced(rollbackCandidate, this.verifiedJournal);
      renameSync(rollbackCandidate, this.rollbackFile);
      syncPath(this.options.stateDir);
      if (existsSync(this.decisionFile)) {
        rmSync(this.decisionFile);
        syncPath(this.options.stateDir);
      }
      writeSynced(candidate, text);
      renameSync(candidate, this.file);
      syncPath(this.file);
      syncPath(this.options.stateDir);
      const decision: Decision = {
        version: 1,
        transaction,
        candidate: digest(text),
        predecessor: transaction.predecessor,
        outputs: outputEvidence(journal),
      };
      writeSynced(decisionCandidate, JSON.stringify(decision));
      deciding = true;
      renameSync(decisionCandidate, this.decisionFile);
      syncPath(this.decisionFile);
      syncPath(this.options.stateDir);
      this.verifiedJournal = text;
    } catch (cause) {
      if (deciding) {
        this.journalBlocked = true;
        throw new JournalCommitUncertainError("Operation final commit outcome is unknown", {
          cause,
        });
      }
      throw cause;
    } finally {
      for (const path of [candidate, rollbackCandidate, decisionCandidate])
        try {
          rmSync(path, { force: true });
        } catch {}
    }
  }

  private judge(): number {
    this.judgedAt = Math.max(this.judgedAt, this.now());
    return this.judgedAt;
  }
  private remember(tag: string, record: Spent): void {
    this.history.set(tag, record);
    if (this.history.size > HISTORY_LIMIT) {
      const oldest = this.history.keys().next().value as string;
      const issued = deviceExecTagTime(oldest);
      if (issued === null) throw Error("Cannot retire a command without an issue time");
      this.watermark = Math.max(this.watermark, issued);
      this.history.delete(oldest);
    }
  }
  private expireRetained(): void {
    if (this.journalBlocked) return;
    let changed = false;
    const at = this.judge();
    // Remove private files only after the commit no longer references their bytes.
    const garbage: string[] = [];
    for (const [id, entry] of this.entries)
      if (
        prunable(entry, at) &&
        !this.live.has(id) &&
        !this.cancellations.has(id) &&
        !this.spools.has(id) &&
        !this.outputReads.has(id) &&
        !this.controlWrites.has(id)
      ) {
        if (entry.revoked) garbage.push(this.controlFile(entry));
        if (entry.background) garbage.push(this.tailFile(id));
        this.remember(id, spent(entry));
        this.entries.delete(id);
        changed = true;
      }
    for (const entry of this.entries.values()) {
      if (
        entry.retainUntilMs > this.now() ||
        this.live.has(entry.tag) ||
        this.cancellations.has(entry.tag) ||
        (entry.output && !entry.output.cleaned)
      )
        continue;
      // Only the retained payload goes. A completed entry stays completed (settled for good). An
      // entry that never completed stays unknown and keeps its launch identity: that identity is
      // what marks work of a lost process that may still run (see expiredWithoutWork).
      const completed = entry.state === "completed";
      if (
        Object.hasOwn(entry, "result") ||
        entry.tailBytes !== undefined ||
        (completed && entry.identity !== undefined)
      ) {
        delete entry.result;
        if (entry.tailBytes) garbage.push(this.tailFile(entry.tag));
        delete entry.tailBytes;
        if (completed) delete entry.identity;
        else entry.state = "unknown";
        changed = true;
      }
    }
    if (!changed) return;
    this.persist();
    // after the commit: a crash before it keeps the entry, and its control file with it
    for (const file of garbage)
      try {
        rmSync(file, { force: true });
      } catch {}
  }
  private validate(tag: string) {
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
  ownsWorker(tag: string): boolean {
    return this.owns(tag);
  }
  has(tag: string): boolean {
    return this.entries.has(tag) || this.history.has(tag);
  }
  private async admit(
    request: MacWorkerRequest,
    hash: string,
    retainUntilMs: number,
    signal: AbortSignal,
  ): Promise<{ entry: Entry; fresh: boolean }> {
    return this.serial(() => {
      signal.throwIfAborted();
      this.expireRetained();
      const id = request.tag;
      if (this.history.has(id))
        throw new SandboxOperationOutcomeUnknownError("Command already ran");
      const previous = this.validate(id);
      if (previous) {
        if (previous.revoked) throw new SandboxScopeDeniedError("Operation was revoked");
        if (previous.hash !== hash)
          throw new SandboxScopeDeniedError("Operation input hash mismatch");
        return { entry: previous, fresh: false };
      }
      // Admission may have raced a pruning commit while waiting for the owner.
      this.checkWatermark(id);
      // a draining device admits nothing new; retries of admitted ids above stay recoverable
      if (this.draining)
        throw new SandboxRuntimeError(
          "The device is draining; retry the operation after it reconnects",
        );
      const deadline = request.admitBeforeMs;
      if (deadline <= this.now()) throw new SandboxScopeDeniedError("Operation admission expired");
      if (this.entries.size >= 10000) throw new Error("Operation journal capacity exhausted");
      const machineId = this.options.machineId?.();
      const bootId = currentBootId()?.toLowerCase();
      const entry: Entry = {
        ...(machineId && { machineId }),
        ...(machineId && bootId && { bootId }),
        tag: id,
        ...(request.grant && { grant: request.grant }),
        ...(request.rules.outsideSandbox && { outside: true }),
        ...(request.outsideBinding && { outsideBinding: request.outsideBinding }),
        admitBeforeMs: deadline,
        hash,
        retainUntilMs,
        state: "consumed",
        revoked: false,
      };
      if (entry.grant) budgetLeft(entry.grant);
      this.entries.set(id, entry);
      this.persist();
      return { entry, fresh: true };
    });
  }
  private launch(
    entry: Entry,
    request: MacWorkerRequest,
    signal: AbortSignal,
    background: boolean,
  ): Promise<MacWorkerHandle> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    let resolve!: (v: ExecResult) => void;
    let reject!: (e: unknown) => void;
    const completion = new Promise<ExecResult>((a, b) => {
      resolve = a;
      reject = b;
    });
    void completion.catch(() => {});
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    // Retain a UTF-8 prefix in arrival order. The managed artifact still receives
    // the full byte stream even past maxOutputBytes.
    let remaining = request.args.maxOutputBytes;
    const appendTail = (stream: "stdout" | "stderr", text: string) => {
      if (!background || !text || entry.truncated || entry.tailFailed) return;
      const size = Buffer.byteLength(text);
      if (size > remaining) {
        entry.truncated = true;
        const bytes = Buffer.from(text);
        while (remaining > 0 && ((bytes[remaining] as number) & 0xc0) === 0x80) remaining--;
        text = bytes.subarray(0, remaining).toString();
      }
      if (!text) return;
      remaining -= Buffer.byteLength(text);
      try {
        entry.tailBytes = appendCommandTail(
          this.tailFile(entry.tag),
          entry.tailBytes ?? 0,
          stream,
          text,
        );
      } catch (error) {
        if (entry.output) throw error;
        // A native tail has no separate collector. Cancel its exact worker while
        // retaining ownership until completion, even on the decoder's final flush.
        entry.tailFailed = true;
        controller.abort(error);
      }
    };
    const live: Live = { controller, completion };
    this.live.set(entry.tag, live);
    if (entry.grant) this.arm(entry);
    this.options.onLiveChanged?.(true);
    const promise = (async () => {
      let released = false;
      try {
        const worker = await (this.options.start ?? startMacOperationWorker)(
          {
            ...request,
            ...(process.platform === "linux" ? { linuxReceiptPrefix: this.receiptPrefix } : {}),
            beforeLaunch: async () => {
              await request.beforeLaunch();
              if (entry.grant) budgetLeft(entry.grant);
              await this.serial(() => {
                if (entry.revoked || controller.signal.aborted)
                  throw new SandboxScopeDeniedError("Operation revoked before launch");
                // not a scope refusal: the device was too slow to start it in time, nothing ran
                // (a plain error reaches the deployment as the machine's definite failure)
                if (entry.admitBeforeMs <= this.now())
                  throw new Error(
                    "The device was too busy to start this operation before its admission expired, so nothing ran; retry the call",
                  );
              });
            },
            onTreeObserved: () => {
              // Signal delivery stays independent of journal IO. Keep the observed
              // descendants for retries even if the worker subsequently disconnects.
              void this.serial(() => {
                if (entry.identity && entry.state !== "completed") this.persist();
              }).catch(() => {});
            },
            onLaunch: async (identity) => {
              await this.serial(() => {
                if (entry.revoked)
                  throw new SandboxScopeDeniedError("Operation revoked during launch");
                // the spawner's reading next to the spawn; a worker that reads none gets this later
                // one (wall clock, not `now`): a late time can only make a live leader unprovable
                entry.identity =
                  identity.launchedAtMs === undefined
                    ? { ...identity, launchedAtMs: Date.now() }
                    : identity;
                entry.state = "running";
                this.persist();
              });
              await request.onLaunch(identity);
              if (entry.grant) budgetLeft(entry.grant);
              if (entry.revoked) throw Error("Revoked before release");
            },
            onOutput: async (b, stream = "stdout") => {
              const spool = this.spools.get(entry.tag);
              if (spool) {
                if (entry.output?.state === "uncertain")
                  throw new JournalCommitUncertainError("Managed output commit remains unknown");
                if (entry.output?.state === "fault")
                  throw Error("Managed output collection has failed");
                live.checkpointTail = () => appendTail(stream, decoders[stream].write(b));
                try {
                  await spool.append(b, new AbortController().signal);
                } catch (error) {
                  this.collectorFault(entry, live, error);
                  throw error;
                } finally {
                  delete live.checkpointTail;
                }
              } else appendTail(stream, decoders[stream].write(b));
              await request.onOutput?.(b, stream);
            },
          },
          controller.signal,
        );
        live.worker = worker;
        if (entry.output?.state === "fault" || entry.output?.state === "uncertain")
          this.collectorFault(entry, live);
        live.finished = worker.completion
          .then(
            async (value) => {
              appendTail("stdout", decoders.stdout.end());
              appendTail("stderr", decoders.stderr.end());
              const spool = this.spools.get(entry.tag);
              if (spool && entry.output?.state !== "fault" && entry.output?.state !== "uncertain") {
                try {
                  await spool.flush();
                } catch {
                  this.collectorFault(entry, live);
                }
              }
              await this.serial(() => {
                if (entry.output?.state === "fault" || entry.output?.state === "uncertain") return;
                const oldOutput = entry.output;
                if (oldOutput)
                  entry.output = {
                    ...oldOutput,
                    state: "complete",
                    interruptedCancellation: false,
                  };
                entry.state = "completed";
                // Foreground output goes directly to its original caller. Status and stop
                // need only the exit, merge and network report, even for a 16 MiB capture.
                entry.result = {
                  ...value,
                  ...(entry.tailFailed ? { exitCode: null } : {}),
                  stdout: "",
                  stderr: "",
                };
                if (
                  entry.stop?.outcome === "cancel-pending" &&
                  !this.cancellations.has(entry.tag) &&
                  value &&
                  "exitCode" in value
                )
                  entry.stop = { outcome: "already-exited", ...exitOf(value) };
                try {
                  this.persist();
                  if (entry.identity) discardLinuxReceipt(this.receiptPrefix, entry.identity);
                } catch (error) {
                  if (oldOutput) entry.output = oldOutput;
                  if (entry.output) this.collectorFault(entry, live, error);
                  throw error;
                }
              });
              resolve(value);
            },
            async (error) => {
              if (entry.output) this.collectorFault(entry, live, error);
              appendTail("stdout", decoders.stdout.end());
              appendTail("stderr", decoders.stderr.end());
              // The fault path schedules background persistence after failure credit and
              // cancellation dispatch. A prompt worker rejection must not reintroduce IO here.
              if (!entry.output)
                await this.serial(() => {
                  entry.state = "unknown";
                  this.persist();
                });
              reject(error);
            },
          )
          .finally(async () => {
            const spool = this.spools.get(entry.tag);
            this.spools.delete(entry.tag);
            await spool?.close();
            signal.removeEventListener("abort", abort);
            this.live.delete(entry.tag);
            this.liveEnded(entry.tag);
            this.notifyOwned();
            // a worker that failed after its launch leaves the entry unknown with its identity
            if (entry.state !== "completed" && entry.identity) void this.settleOrphans();
          })
          .catch((error) => {
            if (entry.output) this.collectorFault(entry, live, error);
            entry.state = "unknown";
            delete entry.result;
            reject(
              new SandboxOperationOutcomeUnknownError(
                "Cannot persist the consumed operation outcome",
                { cause: error },
              ),
            );
          });
        await worker.ready;
        released = true;
        if (background) {
          signal.removeEventListener("abort", abort);
          // Only worker readiness confirms that the command got past its gate.
          await this.serial(() => {
            entry.startedAt = new Date(this.now()).toISOString();
            try {
              this.persist();
            } catch (error) {
              delete entry.startedAt;
              throw new SandboxOperationOutcomeUnknownError(
                "Cannot persist the released background command's start time",
                { cause: error },
              );
            }
          });
        }
        return worker;
      } catch (error) {
        signal.removeEventListener("abort", abort);
        controller.abort(error);
        await live.worker?.cancel("Launch failed").catch(() => {});
        await this.serial(() => {
          // Cancellation can commit completion and discard the Linux receipt before returning.
          if (this.settledEntry(entry)) return;
          entry.state = "unknown";
          // A released command already has a durable identity and recovers as unknown.
          // A second write could mask the start-time error if the journal is blocked.
          if (!released) this.persist();
        });
        reject(error);
        // Readiness can fail before worker teardown and its last journal write.
        // Once installed, the completion finalizer alone releases ownership.
        if (!live.finished) {
          this.live.delete(entry.tag);
          this.liveEnded(entry.tag);
          this.notifyOwned();
          if (entry.identity) void this.settleOrphans();
        }
        throw error;
      }
    })();
    return promise;
  }
  async execute(request: MacWorkerRequest, hash: string, signal: AbortSignal): Promise<ExecResult> {
    const { entry, fresh } = await this.admit(
      request,
      hash,
      Math.max(request.admitBeforeMs, this.now() + 60000),
      signal,
    );
    if (!fresh) {
      throw new SandboxOperationOutcomeUnknownError("Consumed operation outcome is unknown");
    }
    const launching = this.launch(entry, request, signal, false);
    const live = this.live.get(entry.tag);
    await launching;
    if (!live)
      throw new SandboxOperationOutcomeUnknownError("Consumed operation outcome is unknown");
    return live.completion;
  }
  async start(
    request: MacWorkerRequest,
    hash: string,
    retainUntilMs: number,
    signal: AbortSignal,
  ): Promise<string> {
    if (!Number.isSafeInteger(retainUntilMs) || retainUntilMs <= this.now())
      throw new SandboxScopeDeniedError("Background retention must be in the future");
    const { entry, fresh } = await this.admit(request, hash, retainUntilMs, signal);
    if (fresh) {
      entry.background = true;
      try {
        await request.beforeLaunch();
        signal.throwIfAborted();
        if (entry.revoked) throw new SandboxScopeDeniedError("Command revoked before start");
        if (request.managedOutput) {
          const spool = await ManagedOutputSpool.create({
            privateRoot: this.outputDir,
            ...request.managedOutput,
            tag: entry.tag,
            helpers: this.helpers,
            barrier: this.options.outputBarrier,
            publish: (locator) =>
              this.serial(() => {
                const previous = entry.output;
                const length = entry.tailBytes;
                const truncated = entry.truncated;
                entry.output = {
                  locator,
                  state: previous?.state ?? "collecting",
                  interruptedCancellation: true,
                };
                try {
                  this.live.get(entry.tag)?.checkpointTail?.();
                  this.persist();
                } catch (error) {
                  // Nothing from a failed append may reach an in-process reader.
                  if (length === undefined) delete entry.tailBytes;
                  else entry.tailBytes = length;
                  if (!truncated) delete entry.truncated;
                  if (previous) entry.output = previous;
                  else delete entry.output;
                  throw error;
                }
              }),
          });
          this.spools.set(entry.tag, spool);
          // An exact stop can settle while the artifact helper opens its files.
          // Acknowledged cancellation must never dispatch a later worker.
          signal.throwIfAborted();
          if (entry.revoked)
            throw new SandboxScopeDeniedError("Command revoked during output setup");
        }
        await this.launch(entry, request, signal, true);
      } catch (error) {
        await this.spools.get(entry.tag)?.close();
        this.spools.delete(entry.tag);
        if (entry.state === "consumed") {
          // Artifact setup failed before launch. The tag is spent but no worker is owed.
          await this.serial(() => {
            entry.state = "unknown";
            entry.stop = { outcome: "stopped" };
            if (entry.output) entry.output.interruptedCancellation = false;
            this.persist();
          });
        }
        throw error;
      }
    } else if (!entry.startedAt)
      throw new SandboxOperationOutcomeUnknownError("Consumed background start outcome is unknown");
    return entry.tag;
  }
  private collectorFault(entry: Entry, live: Live, cause?: unknown): void {
    if (!entry.output) return;
    if (entry.output.state !== "fault")
      entry.output.state =
        cause instanceof JournalCommitUncertainError ||
        (cause === undefined && entry.output.state === "uncertain")
          ? "uncertain"
          : "fault";
    entry.output.interruptedCancellation = entry.stop?.outcome !== "stopped";
    entry.state = "unknown";
    delete entry.result;
    entry.revoked = true;
    if (entry.stop?.outcome !== "stopped") entry.stop = { outcome: "cancel-pending" };
    // Latch exact ownership before doing any new storage work. The next event-loop turn
    // lets the rejected output callback release its failure credit before dispatching cancel.
    if (entry.stop.outcome !== "stopped") this.faultOwners.set(entry.tag, live);
    if (!live.worker) return;
    if (!this.cancellations.has(entry.tag) && entry.stop.outcome !== "stopped") {
      const worker = live.worker;
      const attempt = new Promise<void>((resolve) => setImmediate(resolve))
        .then(async (): Promise<StopResult> => {
          try {
            await worker.cancel("Managed output collection failed", 0);
          } catch {
            return { outcome: "cancel-pending" };
          }
          entry.stop = { outcome: "stopped" };
          if (entry.output) entry.output.interruptedCancellation = false;
          this.faultOwners.delete(entry.tag);
          this.notifyOwned();
          this.scheduleControl(entry);
          return entry.stop;
        })
        .finally(() => {
          this.cancellations.delete(entry.tag);
          this.notifyOwned();
        });
      this.cancellations.set(entry.tag, attempt);
      this.notifyOwned();
    }
    // Register after cancel's dispatch turn. Neither this write nor its journal fallback
    // is awaited by append, failure credit or cancellation; a failed write remains retryable.
    this.scheduleControl(entry);
  }
  private recordStop(entry: Entry) {
    let saved = false;
    try {
      this.persistControl(entry);
      saved = true;
    } catch {}
    try {
      this.persist();
      saved = true;
    } catch {}
    if (saved) this.dirtyControls.delete(entry.tag);
    else this.dirtyControls.add(entry.tag);
    this.notifyOwned();
    return saved;
  }
  private scheduleControl(entry: Entry): void {
    const id = entry.tag;
    const previous = this.controlWrites.get(id) ?? Promise.resolve();
    const writing = previous
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(async () => {
        let saved = false;
        try {
          await this.options.outputBarrier?.("control-persist");
          try {
            this.persistControl(entry);
            saved = true;
          } catch {}
          // Independent attempts: failed sidecar replacement must not suppress a possible
          // durable stopped/fault journal update, nor may a blocked journal suppress control.
          await this.serial(() => {
            this.persist();
            saved = true;
          }).catch(() => {});
          await this.options.outputBarrier?.("control-persisted");
        } finally {
          if (saved) this.dirtyControls.delete(id);
          else this.dirtyControls.add(id);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.controlWrites.get(id) === writing) this.controlWrites.delete(id);
        this.notifyOwned();
      });
    this.controlWrites.set(id, writing);
  }
  private async retained(
    entry: Entry,
    cleanup = false,
  ): Promise<{ spool: ManagedOutputSpool; temporary: boolean }> {
    const live = this.spools.get(entry.tag);
    if (live) return { spool: live, temporary: false };
    if (!entry.output) throw Error("Retained output lost");
    const spool = await ManagedOutputSpool.openExisting({
      privateRoot: this.outputDir,
      artifactRoot: this.outputDir,
      outputPath: "unused",
      tag: entry.tag,
      locator: entry.output.locator,
      cleanup,
      helpers: this.helpers,
      publish: async () => {
        throw Error("Recovered output cannot append");
      },
      barrier: this.options.outputBarrier,
    });
    return { spool, temporary: true };
  }
  async readOutput(
    tag: string,
    opts: { offset: number; maxBytes: number; signal: AbortSignal },
  ): Promise<
    | { data: Uint8Array; offset: number; nextOffset: number; totalBytes: number }
    | { unavailable: "lost" | "expired" }
  > {
    opts = { offset: opts.offset, maxBytes: opts.maxBytes, signal: opts.signal };
    validateOutputRange(opts.offset, opts.maxBytes);
    opts.signal.throwIfAborted();
    const entry = this.validate(tag);
    if (!entry?.output || entry.output.unavailable) return { unavailable: "lost" };
    if (entry.retainUntilMs <= this.now() || entry.output.expired) {
      await this.expireOutput(tag).catch(() => {});
      return { unavailable: "expired" };
    }
    const reading = (async () => {
      let retained: Awaited<ReturnType<MacOperationSupervisor["retained"]>> | undefined;
      try {
        retained = await this.retained(entry);
        return await retained.spool.read(opts);
      } catch {
        opts.signal.throwIfAborted();
        return { unavailable: "lost" as const };
      } finally {
        if (retained?.temporary) {
          const closing = retained.spool.close();
          if (opts.signal.aborted) void closing.catch(() => {});
          else await closing;
        }
      }
    })();
    let readers = this.outputReads.get(tag);
    if (!readers) {
      readers = new Set();
      this.outputReads.set(tag, readers);
    }
    readers.add(reading);
    try {
      return await reading;
    } finally {
      readers.delete(reading);
      if (!readers.size) this.outputReads.delete(tag);
    }
  }

  async expireOutput(tag: string): Promise<void> {
    const entry = this.validate(tag);
    if (
      !entry?.output ||
      entry.output.cleaned ||
      entry.retainUntilMs > this.now() ||
      this.live.has(tag) ||
      this.cancellations.has(tag) ||
      entry.stop?.outcome === "cancel-pending" ||
      entry.output.interruptedCancellation
    )
      return;
    await Promise.allSettled([...(this.outputReads.get(tag) ?? [])]);
    const { spool } = await this.retained(entry, entry.output.expired === true);
    try {
      await spool.expire(
        () =>
          this.serial(() => {
            const previous = entry.output;
            if (previous) entry.output = { ...previous, expired: true };
            try {
              this.persist();
            } catch (error) {
              if (previous) entry.output = previous;
              throw error;
            }
          }),
        () =>
          this.serial(() => {
            const previous = entry.output;
            if (previous) entry.output = { ...previous, cleaned: true };
            try {
              this.persist();
            } catch (error) {
              if (previous) entry.output = previous;
              throw error;
            }
          }),
      );
    } finally {
      await spool.close();
    }
  }
  /**
   * The owner watcher runs while anything is owned: a live worker, a faulted collector's owner or
   * an exact cancellation still settling (an idle socket or a disconnect does not end it).
   */

  private readonly refreshes = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private arm(entry: Entry) {
    const { tag } = entry;
    clearTimeout(this.timers.get(tag));
    const tick = () => {
      if (!entry.grant || !this.live.has(tag)) return;
      let wait: number;
      try {
        wait = budgetLeft(entry.grant);
      } catch {
        void this.stop(tag, { graceMs: 0, signal: new AbortController().signal }).catch(() => {});
        return;
      }
      this.timers.set(tag, setTimeout(tick, Math.min(wait, 1000)).unref());
    };
    tick();
  }
  async refresh(tag: string, next: InstalledDeadline) {
    const result = await this.serial(() => {
      const entry = this.entries.get(tag);
      if (
        !entry?.grant ||
        (!entry.startedAt && entry.background) ||
        entry.revoked ||
        entry.stop ||
        entry.state !== "running" ||
        !this.live.has(tag)
      )
        throw Error("No live command binding");
      const prior = entry.grant;
      budgetLeft(prior);
      budgetLeft(next);
      const { lineageId, revision, expiresAt } = next.deadline;
      if (
        lineageId !== prior.deadline.lineageId ||
        revision < prior.deadline.revision ||
        expiresAt < prior.deadline.expiresAt
      )
        throw Error("Stale grant");
      if (revision === prior.deadline.revision) {
        if (expiresAt !== prior.deadline.expiresAt) throw Error("Conflicting grant");
      } else {
        entry.grant = next;
        try {
          this.persist();
        } catch (error) {
          entry.grant = prior;
          throw error;
        }
        this.arm(entry);
        const worker = this.live.get(tag)?.worker;
        if (worker?.refreshDeadline) {
          const ack = worker.refreshDeadline(next);
          this.refreshes.set(tag, ack);
          void ack
            .catch(() => this.stop(tag, { graceMs: 0, signal: new AbortController().signal }))
            .catch(() => {});
        }
      }
      return { ack: this.refreshes.get(tag), reply: { work: { tag }, lineageId, revision } };
    });
    await result.ack;
    const live = this.entries.get(tag);
    if (
      !live?.grant ||
      live.revoked ||
      live.stop ||
      !this.live.has(tag) ||
      live.grant.deadline.revision !== result.reply.revision
    )
      throw Error("Worker grant no longer active");
    budgetLeft(live.grant);
    return result.reply;
  }
  async stopOutside(signal: AbortSignal, current?: string) {
    const tags = [...this.entries.values()]
      .filter(
        (e) =>
          e.outside &&
          (!current || e.outsideBinding !== current) &&
          (!this.settledEntry(e) || this.dirtyControls.has(e.tag)),
      )
      .map((e) => e.tag);
    const batches = [];
    for (let i = 0; i < tags.length; i += 1000)
      batches.push(this.kill(tags.slice(i, i + 1000), signal));
    await Promise.all(batches);
  }
  private liveEnded(tag: string): void {
    clearTimeout(this.timers.get(tag));
    this.timers.delete(tag);
    this.refreshes.delete(tag);

    try {
      this.options.onLiveEnded?.(tag);
    } catch {
      // an observer never affects the supervisor
    }
  }
  private notifyOwned(): void {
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
  /**
   * Starts a drain: no new admission while it lasts. `drain` (the owner's or the deployment's
   * drain) lasts for this supervisor's life. Transport stop and instance suspend are independent,
   * so a reconnect may clear the former while the latter still prevents launches.
   */
  beginDrain(reason: DrainReason = "drain"): void {
    this.drains.add(reason);
  }
  /**
   * Ends a drain that the deployment's stop began when the program goes on serving (the provider
   * was turned off and the program reconnects): new admissions are taken again. A closed
   * supervisor stays closed.
   */
  endDrain(reason: "stop" | "suspend" = "stop"): void {
    this.drains.delete(reason);
  }
  get isDraining(): boolean {
    return this.draining;
  }
  /**
   * Gives the journal up for good (B4: one supervisor per journal). Only after everything owned
   * settled; the caller then builds the successor from the journal on disk.
   */
  close(): void {
    const o = this.ownership();
    if (o.workers + o.cancellations + o.collectors + o.persistence > 0)
      throw new SandboxWorkUnsettledError("The supervisor still owns work; settle it first");
    this.closed = true;
  }
  get isClosed(): boolean {
    return this.closed;
  }
  /** A lost worker still carrying a launch identity cannot be counted as stopped. */
  unsettled(): number {
    let count = 0;
    for (const e of this.entries.values()) if (this.owns(e.tag) || !this.settledEntry(e)) count++;
    return count;
  }
  // A watermark, an expired reservation or an unknown outcome cannot prove exit.
  async debtExits(machineId: string) {
    // Join normal startup recovery. A challenge itself cannot authorize a stop.
    await this.reaping;
    const tags = new Set<string>();
    const boot = currentBootId()?.toLowerCase();
    if (!boot) return tags;
    if (
      this.closed ||
      this.journalBlocked ||
      !existsSync(this.file) ||
      readFileSync(this.file, "utf8") !== this.verifiedJournal
    )
      return tags;
    for (const e of parseJournal(this.verifiedJournal).entries) {
      if (
        e.machineId !== machineId ||
        e.bootId !== boot ||
        this.entries.get(e.tag)?.stop?.outcome === "cancel-pending" ||
        this.owns(e.tag) ||
        this.dirtyControls.has(e.tag) ||
        this.controlWrites.has(e.tag) ||
        e.stop?.outcome === "cancel-pending"
      )
        continue;
      if (
        e.state === "completed" ||
        e.stop?.outcome === "stopped" ||
        e.stop?.outcome === "already-exited"
      )
        tags.add(e.tag);
    }
    return tags;
  }
  private owns(id: string): boolean {
    return this.live.has(id) || this.faultOwners.has(id) || this.cancellations.has(id);
  }
  private reaping: Promise<void> = Promise.resolve();
  /**
   * Settles unknown entries whose recorded launch identity no process of this run owns: work of an
   * earlier device process (it crashed or restarted while the work ran) and workers of this one
   * that failed after their launch. macOS reaps proven leaders and their groups.
   * Linux requires proof from a dedicated child subreaper or a later boot. Anything
   * unprovable stays an obligation. Passes serialize and never reject.
   */
  settleOrphans(): Promise<void> {
    const orphans = this.options.orphans;
    if (!orphans && !this.options.linuxSessionsGone) return Promise.resolve();
    this.reaping = this.reaping.then(() => this.reapPass(orphans)).catch(() => {});
    return this.reaping;
  }
  private async reapPass(orphans?: OrphanProcesses): Promise<void> {
    if (this.closed || this.journalBlocked) return;
    const candidates = [...this.entries.values()].filter(
      (e) =>
        e.identity !== undefined &&
        e.state !== "completed" &&
        e.stop?.outcome !== "stopped" &&
        e.stop?.outcome !== "already-exited" &&
        // a launch in progress or a live worker of this run: its own worker owns the process
        e.state !== "consumed" &&
        e.state !== "running" &&
        !this.owns(e.tag),
    );
    if (!candidates.length) return;
    const identities = candidates.map((e) => e.identity as TrustedLaunchIdentity);
    const settled = orphans
      ? await reapOrphans(
          orphans,
          candidates.map((e, i) => ({
            identity: identities[i] as TrustedLaunchIdentity,
            admitBeforeMs: e.admitBeforeMs,
          })),
        )
      : await this.options.linuxSessionsGone?.(identities);
    if (!settled) return;
    await this.serial(() => {
      if (this.closed) return;
      const changed: {
        e: Entry;
        identity: TrustedLaunchIdentity;
        stop?: StopResult;
        cancel?: boolean;
      }[] = [];
      candidates.forEach((e, i) => {
        const identity = identities[i] as TrustedLaunchIdentity;
        if (!settled[i] || e.identity !== identity || this.owns(e.tag)) return;
        changed.push({
          e,
          identity,
          ...(e.stop ? { stop: e.stop } : {}),
          ...(e.output ? { cancel: e.output.interruptedCancellation } : {}),
        });
        delete e.identity;
        e.stop = { outcome: "stopped" };
        if (e.output) e.output.interruptedCancellation = false;
      });
      if (!changed.length) return;
      try {
        this.persist();
        for (const { identity } of changed) discardLinuxReceipt(this.receiptPrefix, identity);
      } catch (error) {
        // not durable: nothing settled
        for (const { e, identity, stop, cancel } of changed) {
          e.identity = identity;
          if (stop) e.stop = stop;
          else delete e.stop;
          if (e.output && cancel !== undefined) e.output.interruptedCancellation = cancel;
        }
        throw error;
      }
    });
  }
  /** An entry (not owned by this process) whose work can have no effect any more. */
  private settledEntry(e: Entry): boolean {
    return (
      e.state === "completed" ||
      e.stop?.outcome === "stopped" ||
      e.stop?.outcome === "already-exited" ||
      this.expiredWithoutWork(e)
    );
  }
  private expiredWithoutWork(e: Entry): boolean {
    // A restart cannot prove the outcome of a recent, unacknowledged launch.
    return (
      !this.journalBlocked &&
      e.state === "unknown" &&
      e.identity === undefined &&
      (e.revoked || (e.retainUntilMs <= this.now() && (!e.output || e.output.cleaned === true)))
    );
  }
  /**
   * Waits until nothing is owned: acknowledged workers (whatever happened to their start RPC),
   * collectors, pending exact cancellations and deferred persistence. Status, reads, tails, stops
   * and reconciliation keep working meanwhile. When `signal` aborts first it throws
   * {@link DrainPendingError} with what is still owned; it never declares a drain from an empty
   * request table. A control write that keeps failing stays owned (dirty) until it succeeds.
   */
  async settle(signal: AbortSignal): Promise<void> {
    const aborted = new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    const empty = (o: SupervisorOwnership) =>
      o.workers + o.cancellations + o.collectors + o.persistence === 0;
    const retried = new Set<string>();
    while (!empty(this.ownership())) {
      if (signal.aborted) throw new DrainPendingError(this.ownership());
      // a dirty control with no write in flight is retried once per drain; one that fails again
      // stays owned until the drain gives up (no write loop)
      for (const id of this.dirtyControls) {
        const entry = this.entries.get(id);
        if (entry && !this.controlWrites.has(id) && !retried.has(id)) {
          retried.add(id);
          this.scheduleControl(entry);
        }
      }
      const waits: Promise<unknown>[] = [this.queue.catch(() => {})];
      const o = this.ownership();
      // only failed persistence is left: nothing to wait for but the drain's end
      if (
        o.workers + o.cancellations + o.collectors === 0 &&
        this.controlWrites.size === 0 &&
        this.outputReads.size === 0
      )
        waits.push(aborted);
      for (const live of [...this.live.values(), ...this.faultOwners.values()])
        waits.push(
          live.completion.catch(() => {}),
          live.finished?.catch(() => {}) ?? live.completion,
        );
      waits.push(...this.cancellations.values(), ...this.controlWrites.values());
      for (const readers of this.outputReads.values()) waits.push(...readers);
      await Promise.race([Promise.allSettled(waits), aborted]);
      // let finally() handlers that release ownership run before checking again
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  async settled(id: string): Promise<void> {
    const live = this.live.get(id);
    try {
      await live?.completion;
    } finally {
      await live?.finished;
      await this.queue;
      while (this.controlWrites.has(id)) await this.controlWrites.get(id);
    }
  }
  async status(tag: string, signal: AbortSignal): Promise<ExecStatus> {
    signal.throwIfAborted();
    const e = this.validate(tag);
    if (!e) {
      if (this.history.has(tag)) return { state: "exited", exitCode: null };
      if (this.journalBlocked)
        throw new SandboxOperationOutcomeUnknownError("Command journal is uncertain");
      return { state: covered(tag, this.watermark) ? "too_old" : "unknown" };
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
    if (this.owns(tag)) return { state: "running" };
    if (this.settledEntry(e)) return { state: "exited", exitCode: null };
    throw new SandboxOperationOutcomeUnknownError("The command may still be running");
  }
  async tail(
    tag: string,
    opts: { fromByte: number; maxBytes: number; signal: AbortSignal },
  ): Promise<ExecTail> {
    opts.signal.throwIfAborted();
    const e = this.validate(tag);
    validateOutputRange(opts.fromByte, opts.maxBytes);
    const result = { stdout: "", stderr: "", nextByte: opts.fromByte, truncated: false };
    if (!e) return result;
    if (
      e.output?.unavailable ||
      e.tailFailed ||
      (e.background && !e.output && e.state === "unknown")
    )
      throw new SandboxOperationOutcomeUnknownError("Retained output is uncertain");
    if (e.retainUntilMs <= this.now() && !this.owns(tag)) {
      await this.expireOutput(tag);
      this.expireRetained();
      return result;
    }
    try {
      return readCommandTail(
        this.tailFile(tag),
        e.tailBytes ?? 0,
        e.truncated === true,
        opts.fromByte,
        opts.maxBytes,
      );
    } catch (cause) {
      if (cause instanceof SandboxScopeDeniedError) throw cause;
      throw new SandboxOperationOutcomeUnknownError("Retained output is uncertain", { cause });
    }
  }
  /**
   * Reserve never-seen tags in the same queue that admits commands. A stop can arrive
   * before its start, even on another socket. The compact record (or the watermark
   * after eviction) must prevent that start after a restart too.
   */
  private fenceStarts(tags: string[]): void {
    const unseen = tags.filter((tag) => !this.has(tag) && !covered(tag, this.watermark));
    if (!unseen.length) return;
    const previous = new Map(this.history);
    const watermark = this.watermark;
    try {
      for (const tag of unseen) this.remember(tag, { hash: "stopped", startedAt: null });
      this.persist();
    } catch (cause) {
      this.history = previous;
      this.watermark = watermark;
      throw new SandboxOperationOutcomeUnknownError("Cannot persist command stops", { cause });
    }
  }

  validateKill(tags: string[]): void {
    if (tags.length > 1000) throw new SandboxScopeDeniedError("Too many command tags");
    for (const tag of tags) {
      this.validate(tag);
      if (this.has(tag) || covered(tag, this.watermark)) continue;
      const issued = deviceExecTagTime(tag);
      if (issued === null || issued > this.now() + CLOCK_SKEW_MS)
        throw new SandboxScopeDeniedError("Invalid or future command tag");
    }
  }

  async kill(
    tags: string[],
    signal: AbortSignal,
  ): Promise<{ killed: string[]; stopped: string[] }> {
    signal.throwIfAborted();
    this.validateKill(tags);
    const unique = [...new Set(tags)];
    const fenced = this.serial(() => this.fenceStarts(unique));
    // An earlier lost worker may have finished since the previous stop request.
    const recovery = unique.some(
      (tag) => this.entries.get(tag)?.state === "unknown" && this.entries.get(tag)?.identity,
    )
      ? this.settleOrphans()
      : undefined;
    // Dispatch every exact cancellation, even when the shared journal or a sibling
    // fails. Only durable settlement counts as a stop acknowledgment.
    const attempts = unique.map(async (tag) => {
      const entry = this.validate(tag);
      const live = this.owns(tag);
      if (!live && entry?.identity && recovery) await recovery;
      if (!entry || (!live && this.settledEntry(entry))) return;
      const stop = await this.stop(tag, { graceMs: 0, signal });
      if (stop.outcome === "cancel-pending")
        throw new SandboxWorkUnsettledError("A tagged command has not stopped yet");
      if (live && stop.outcome === "stopped") return tag;
    });
    const [, results] = await Promise.all([fenced, Promise.all(attempts)]);
    return this.serial(() => {
      signal.throwIfAborted();
      const records = unique.map((tag) => this.entries.get(tag));
      for (const [i, tag] of unique.entries()) {
        const entry = records[i];
        if (
          this.owns(tag) ||
          (entry
            ? !this.settledEntry(entry)
            : !this.history.has(tag) && !covered(tag, this.watermark))
        )
          throw new SandboxWorkUnsettledError("A tagged command has not stopped yet");
      }
      if (this.journalBlocked) {
        // An independent control file can still confirm an owned stop against a
        // previously committed launch. No inference from an uncertain journal.
        const committed = new Set(parseJournal(this.verifiedJournal).entries.map((e) => e.tag));
        for (const entry of records) {
          if (!entry || !committed.has(entry.tag) || entry.stop?.outcome !== "stopped")
            throw new SandboxOperationOutcomeUnknownError("Command journal is uncertain");
          this.persistControl(entry);
        }
      } else this.persist();
      return { killed: results.filter((tag): tag is string => tag !== undefined), stopped: unique };
    });
  }
  async stop(tag: string, opts: { graceMs: number; signal: AbortSignal }): Promise<StopResult> {
    opts.signal.throwIfAborted();
    if (!Number.isFinite(opts.graceMs) || opts.graceMs < 0 || opts.graceMs > 30000)
      throw new SandboxScopeDeniedError("Invalid stop grace");
    const e = this.validate(tag);
    if (!e) return { outcome: "lost" };
    if (e.output?.state === "fault" || e.output?.state === "uncertain" || e.output?.unavailable) {
      if (e.stop?.outcome === "stopped") {
        if (this.dirtyControls.has(e.tag)) this.scheduleControl(e);
        return e.stop;
      }
      const live = this.live.get(tag) ?? this.faultOwners.get(tag);
      if (live) this.collectorFault(e, live);
      return { outcome: "cancel-pending" };
    }
    let outcome: StopResult | Promise<StopResult> = { outcome: "cancel-pending" };
    await this.serial(() => {
      if (e.output?.state === "fault" || e.output?.state === "uncertain" || e.output?.unavailable) {
        const live = this.live.get(tag) ?? this.faultOwners.get(tag);
        if (live) this.collectorFault(e, live);
        outcome = e.stop?.outcome === "stopped" ? e.stop : { outcome: "cancel-pending" };
        return;
      }
      const active = this.cancellations.get(tag);
      if (active) {
        outcome = active;
        return;
      }
      if (e.stop && e.stop.outcome !== "cancel-pending") {
        if (this.dirtyControls.has(tag) && !this.recordStop(e)) return;
        outcome = e.stop;
        return;
      }
      if (e.state === "completed" && e.result && "exitCode" in e.result) {
        e.stop = { outcome: "already-exited", ...exitOf(e.result) };
        outcome = e.stop;
        if (!this.journalBlocked) this.persist();
        return;
      }
      const live = this.live.get(tag);
      if (!live) {
        // The worker can only be released after the identity commit. Absence
        // proves no release only in a verified journal. A consumed predecessor
        // with an uncertain successor cannot certify a stop.
        if ((!this.journalBlocked && e.identity === undefined) || e.state === "completed") {
          e.revoked = true;
          e.stop = { outcome: "stopped" };
          this.persistControl(e);
          try {
            this.persist();
          } catch {}
          outcome = e.stop;
          return;
        }
        // a lost process's stop is owed until `settleOrphans` proves it gone: nothing new to record
        if (e.revoked && e.stop?.outcome === "cancel-pending") return;
      }
      e.revoked = true;
      e.stop = { outcome: "cancel-pending" };
      // Dispatch before any synchronous filesystem work. The cancellation is owned
      // until exit, even when neither durable store accepts the stop intent.
      if (!live) {
        this.recordStop(e);
        return;
      }
      const dispatched = (async () => {
        if (live.worker) await live.worker.cancel("Stopped", opts.graceMs);
        else live.controller.abort("Stopped");
      })();
      const attempt = dispatched
        .then(
          async (): Promise<StopResult> => {
            await live.completion.catch(() => {});
            await live.finished;
            await this.serial(() => {
              if (e.stop?.outcome === "cancel-pending") {
                // the killed command's writes were merged as it ended: its report goes with the stop
                e.stop = { outcome: "stopped", ...mergeOf(e.result) };
                if (e.output) e.output.interruptedCancellation = false;
                this.faultOwners.delete(tag);
                this.notifyOwned();
                this.recordStop(e);
              }
            });
            return this.dirtyControls.has(tag)
              ? { outcome: "cancel-pending" }
              : (e.stop ?? { outcome: "cancel-pending" });
          },
          (): StopResult => ({ outcome: "cancel-pending" }),
        )
        .finally(async () => {
          await this.serial(() => {
            this.cancellations.delete(tag);
            this.notifyOwned();
            if (
              e.stop?.outcome === "cancel-pending" &&
              e.output?.state !== "fault" &&
              e.output?.state !== "uncertain" &&
              e.state === "completed" &&
              e.result &&
              "exitCode" in e.result
            ) {
              e.stop = { outcome: "already-exited", ...exitOf(e.result) };
              this.persist();
            }
          });
        });
      this.cancellations.set(tag, attempt);
      this.recordStop(e);
      outcome = attempt;
    });
    return outcome;
  }

  /**
   * Exact-stops every operation this supervisor owns live (a live or faulted worker), each by its
   * recorded tag, never a PID or marker scan; `backgroundOnly` limits it to live background tasks.
   * Resolves with each outcome once its attempt settled or `signal` aborted: an attempt that has
   * not settled by then reports `cancel-pending` and stays owned (and journaled as pending).
   */
  async stopOwned(opts: {
    backgroundOnly: boolean;
    graceMs: number;
    signal: AbortSignal;
  }): Promise<{ tag: string; result: StopResult }[]> {
    const ids = opts.backgroundOnly
      ? [...this.live.keys()].filter((tag) => this.entries.get(tag)?.background)
      : new Set([...this.live.keys(), ...this.faultOwners.keys()]);
    const pending = (): StopResult => ({ outcome: "cancel-pending" });
    const aborted = new Promise<StopResult>((resolve) => {
      if (opts.signal.aborted) resolve(pending());
      else opts.signal.addEventListener("abort", () => resolve(pending()), { once: true });
    });
    return Promise.all(
      [...ids].flatMap((tag) => {
        const entry = this.entries.get(tag);
        if (!entry) return [];
        const attempt = opts.signal.aborted
          ? Promise.resolve(pending())
          : this.stop(entry.tag, { graceMs: opts.graceMs, signal: opts.signal }).catch(pending);
        return [Promise.race([attempt, aborted]).then((result) => ({ tag, result }))];
      }),
    );
  }
  async reconcile(signal: AbortSignal): Promise<void> {
    for (const e of this.entries.values()) {
      signal.throwIfAborted();
      if (e.output?.state === "fault" || e.output?.state === "uncertain" || e.output?.unavailable)
        this.scheduleControl(e);
      if (this.dirtyControls.has(e.tag) && !this.controlWrites.has(e.tag)) this.scheduleControl(e);
      if (e.stop?.outcome === "cancel-pending") await this.stop(e.tag, { graceMs: 0, signal });
      if (e.output && e.retainUntilMs <= this.now()) await this.expireOutput(e.tag);
    }
  }
}
