import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SandboxOperationOutcomeUnknownError } from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../../boot-id.js";
import { sweepLinuxReceipts } from "../linux-orphans.js";
import { digest, SandboxRuntimeError } from "../operation-types.js";
import { finalizeRecoveredOutput } from "../output-spool.js";
import { timed } from "../transfer-timing.js";
import {
  parseJournal,
  syncPath,
  validateCommitDecision,
  validateSuccessor,
  writeSynced,
} from "./journal-codec.js";
import type { SupervisorState } from "./state.js";
import {
  covered,
  type Decision,
  type Entry,
  type Journal,
  JournalCommitUncertainError,
  outputEvidence,
  prunable,
  spent,
} from "./types.js";

function warnLegacyJournal(state: SupervisorState): void {
  const { options } = state;
  const previous = join(options.stateDir, `operation-journal-${digest(options.deviceId)}.json`);
  if (["", ".rollback", ".decision"].some((suffix) => existsSync(previous + suffix)))
    (options.onDiagnostic ?? console.error)(
      `A previous device protocol journal exists at ${previous}. Check for commands left running by the old program. Its state was not read or removed.`,
    );
}

function finalizeNewOutputs(state: SupervisorState, prior: Journal, next: Journal): void {
  for (const entry of next.entries) {
    const old = prior.entries.find((e) => e.tag === entry.tag);
    if (
      entry.output &&
      !entry.output.expired &&
      JSON.stringify(old?.output) !== JSON.stringify(entry.output)
    )
      finalizeRecoveredOutput(state.outputDir, state.helpers, entry.output.locator);
  }
}

function resolveCommittedCandidate(
  state: SupervisorState,
  predecessor: string,
): { selected: string; uncertain: Journal | undefined } {
  let selected = predecessor;
  let uncertain: Journal | undefined;
  if (!existsSync(state.file)) return { selected, uncertain };
  const candidate = readFileSync(state.file, "utf8");
  // An identical checkpoint is itself the durable floor, including a previous ACK.
  if (candidate === predecessor) return { selected: candidate, uncertain };
  if (!existsSync(state.decisionFile)) return { selected, uncertain };
  try {
    const next = parseJournal(candidate);
    const prior = parseJournal(predecessor);
    uncertain = next;
    const decision = JSON.parse(readFileSync(state.decisionFile, "utf8")) as Decision;
    validateCommitDecision(decision, next, prior, candidate, predecessor, state.options.deviceId);
    validateSuccessor(prior, next);
    finalizeNewOutputs(state, prior, next);
    // Readable decision bytes are not proof of the former syscall's outcome. Validate
    // and finalize all evidence anew before exposing the successor after restart.
    syncPath(state.file);
    syncPath(state.decisionFile);
    syncPath(state.options.stateDir);
    selected = candidate;
    uncertain = undefined;
  } catch {
    state.journalBlocked = true;
    // Never report a shorter successful snapshot if C could have been acknowledged.
  }
  return { selected, uncertain };
}

function markBlockedEntries(raw: Journal): void {
  for (const entry of raw.entries) {
    entry.state = "unknown";
    delete entry.result;
    if (entry.output) entry.output.unavailable = true;
  }
}

function mergeUncertainEntries(raw: Journal, uncertain: Journal): void {
  for (const candidate of uncertain.entries) {
    const old = raw.entries.find((e) => e.tag === candidate.tag);
    if (JSON.stringify(old) === JSON.stringify(candidate)) continue;
    if (old) {
      old.state = "unknown";
      delete old.result;
      if (old.output) old.output.unavailable = true;
      continue;
    }
    // Preserve possibly consumed identities without treating a candidate as a commit.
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

export function recoverControl(state: SupervisorState, entry: Entry): void {
  const file = state.controlFile(entry);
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
    syncPath(state.options.stateDir);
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
    state.journalBlocked = true;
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

export function recoverJournal(state: SupervisorState): void {
  warnLegacyJournal(state);
  const predecessor = existsSync(state.rollbackFile)
    ? readFileSync(state.rollbackFile, "utf8")
    : state.verifiedJournal;
  if (existsSync(state.file) && !existsSync(state.rollbackFile))
    throw Error("Operation journal predecessor is missing");
  if (existsSync(state.decisionFile) && !existsSync(state.file)) state.journalBlocked = true;
  const { selected, uncertain } = resolveCommittedCandidate(state, predecessor);
  state.verifiedJournal = selected;
  const raw = parseJournal(selected);
  state.history = new Map(raw.history);
  state.watermark = raw.watermark ?? -1;
  if (state.journalBlocked && !uncertain) markBlockedEntries(raw);
  if (uncertain) mergeUncertainEntries(raw, uncertain);
  for (const e of raw.entries) {
    recoverControl(state, e);
    if (e.state === "running" || e.state === "consumed") e.state = "unknown";
    if (
      e.output &&
      e.output.state !== "complete" &&
      e.output.interruptedCancellation &&
      e.stop?.outcome !== "stopped"
    )
      e.stop = { outcome: "cancel-pending" };
    state.entries.set(e.tag, e);
  }
  if (process.platform === "linux" && !state.journalBlocked) {
    sweepLinuxReceipts(
      state.options.stateDir,
      state.options.deviceId,
      new Set(
        raw.entries.flatMap((entry) =>
          entry.identity && !state.settledEntry(entry) ? [entry.identity.token] : [],
        ),
      ),
    );
  }
}

export function persistControl(state: SupervisorState, entry: Entry): void {
  state.options.beforePersist?.();
  const file = state.controlFile(entry);
  const temporary = `${file}.${randomUUID()}.candidate`;
  let fault = entry.output?.state === "fault";
  let stopped = entry.stop?.outcome === "stopped";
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
    syncPath(state.options.stateDir);
  } finally {
    try {
      rmSync(temporary, { force: true });
    } catch {}
  }
}

function persistNow(state: SupervisorState): void {
  if (state.closed)
    throw new SandboxRuntimeError("This instance was closed; reconnect before retrying");
  if (state.journalBlocked)
    throw Error("Operation journal requires recovery after uncertain commit");
  state.options.beforePersist?.();
  const prior = parseJournal(state.verifiedJournal);
  const transaction = {
    id: randomUUID(),
    revision: (prior.transaction?.revision ?? 0) + 1,
    predecessor: digest(state.verifiedJournal),
    deviceId: state.options.deviceId,
    at: state.judge(),
  };
  const journal: Journal = {
    version: 1,
    transaction,
    entries: [...state.entries.values()],
    history: [...state.history],
    watermark: state.watermark,
  };
  const text = JSON.stringify(journal);
  if (Buffer.byteLength(text) > 64 * 1024 * 1024)
    throw Error("Operation journal capacity exhausted");
  mkdirSync(state.options.stateDir, { recursive: true, mode: 0o700 });
  const candidate = `${state.file}.${transaction.id}.candidate`;
  const rollbackCandidate = `${state.rollbackFile}.${transaction.id}.candidate`;
  const decisionCandidate = `${state.decisionFile}.${transaction.id}.candidate`;
  let deciding = false;
  try {
    // Advance the durable floor before touching C. Keep the old decision until the floor
    // is synced: a crash here must still retain the previous acknowledged successor.
    writeSynced(rollbackCandidate, state.verifiedJournal);
    renameSync(rollbackCandidate, state.rollbackFile);
    syncPath(state.options.stateDir);
    if (existsSync(state.decisionFile)) {
      rmSync(state.decisionFile);
      syncPath(state.options.stateDir);
    }
    writeSynced(candidate, text);
    renameSync(candidate, state.file);
    syncPath(state.file);
    syncPath(state.options.stateDir);
    const decision: Decision = {
      version: 1,
      transaction,
      candidate: digest(text),
      predecessor: transaction.predecessor,
      outputs: outputEvidence(journal),
    };
    writeSynced(decisionCandidate, JSON.stringify(decision));
    deciding = true;
    renameSync(decisionCandidate, state.decisionFile);
    syncPath(state.decisionFile);
    syncPath(state.options.stateDir);
    state.verifiedJournal = text;
  } catch (cause) {
    if (deciding) {
      state.journalBlocked = true;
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

export function persist(state: SupervisorState): void {
  timed("supervisor", "journal", () => persistNow(state));
}

function canPruneEntry(state: SupervisorState, id: string, entry: Entry, at: number): boolean {
  return (
    prunable(entry, at) &&
    !state.live.has(id) &&
    !state.cancellations.has(id) &&
    !state.spools.has(id) &&
    !state.outputReads.has(id) &&
    !state.controlWrites.has(id)
  );
}

function pruneSettledEntries(state: SupervisorState, at: number, garbage: string[]): boolean {
  let changed = false;
  for (const [id, entry] of state.entries) {
    if (!canPruneEntry(state, id, entry, at)) continue;
    if (entry.revoked) garbage.push(state.controlFile(entry));
    if (entry.background) garbage.push(state.tailFile(id));
    state.remember(id, spent(entry));
    state.entries.delete(id);
    changed = true;
  }
  return changed;
}

function clearExpiredPayloads(state: SupervisorState, garbage: string[]): boolean {
  let changed = false;
  for (const entry of state.entries.values()) {
    if (
      entry.retainUntilMs > state.now() ||
      state.live.has(entry.tag) ||
      state.cancellations.has(entry.tag) ||
      (entry.output && !entry.output.cleaned)
    )
      continue;
    // Only the retained payload goes. A completed entry stays completed (settled for good). An
    // entry that never completed stays unknown and keeps its launch identity: that identity is
    // what marks work of a lost process that may still run (see expiredWithoutWork).
    const completed = entry.state === "completed";
    if (
      !Object.hasOwn(entry, "result") &&
      entry.tailBytes === undefined &&
      (!completed || entry.identity === undefined)
    )
      continue;
    delete entry.result;
    if (entry.tailBytes) garbage.push(state.tailFile(entry.tag));
    delete entry.tailBytes;
    if (completed) delete entry.identity;
    else entry.state = "unknown";
    changed = true;
  }
  return changed;
}

export function expireRetained(state: SupervisorState): void {
  if (state.journalBlocked) return;
  const at = state.judge();
  // Remove private files only after the commit no longer references their bytes.
  const garbage: string[] = [];
  const pruned = pruneSettledEntries(state, at, garbage);
  const cleared = clearExpiredPayloads(state, garbage);
  if (!pruned && !cleared) return;
  persist(state);
  // after the commit: a crash before it keeps the entry, and its control file with it
  for (const file of garbage)
    try {
      rmSync(file, { force: true });
    } catch {}
}

/**
 * Reserve never-seen tags in the same queue that admits commands. A stop can arrive
 * before its start, even on another socket. The compact record (or the watermark
 * after eviction) must prevent that start after a restart too.
 */
export function fenceStarts(state: SupervisorState, tags: string[]): void {
  const unseen = tags.filter((tag) => !state.has(tag) && !covered(tag, state.watermark));
  if (!unseen.length) return;
  const previous = new Map(state.history);
  const watermark = state.watermark;
  try {
    for (const tag of unseen) state.remember(tag, { hash: "stopped", startedAt: null });
    persist(state);
  } catch (cause) {
    state.history = previous;
    state.watermark = watermark;
    throw new SandboxOperationOutcomeUnknownError("Cannot persist command stops", { cause });
  }
}

export function recordStop(state: SupervisorState, entry: Entry): boolean {
  let saved = false;
  try {
    persistControl(state, entry);
    saved = true;
  } catch {}
  try {
    persist(state);
    saved = true;
  } catch {}
  if (saved) state.dirtyControls.delete(entry.tag);
  else state.dirtyControls.add(entry.tag);
  state.notifyOwned();
  return saved;
}

export function scheduleControl(state: SupervisorState, entry: Entry): void {
  const id = entry.tag;
  const previous = state.controlWrites.get(id) ?? Promise.resolve();
  const writing = previous
    .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
    .then(async () => {
      let saved = false;
      try {
        await state.options.outputBarrier?.("control-persist");
        try {
          persistControl(state, entry);
          saved = true;
        } catch {}
        // Independent attempts: failed sidecar replacement must not suppress a possible
        // durable stopped/fault journal update, nor may a blocked journal suppress control.
        await state
          .serial(() => {
            persist(state);
            saved = true;
          })
          .catch(() => {});
        await state.options.outputBarrier?.("control-persisted");
      } finally {
        if (saved) state.dirtyControls.delete(id);
        else state.dirtyControls.add(id);
      }
    })
    .catch(() => {})
    .finally(() => {
      if (state.controlWrites.get(id) === writing) state.controlWrites.delete(id);
      state.notifyOwned();
    });
  state.controlWrites.set(id, writing);
}

// A watermark, an expired reservation or an unknown outcome cannot prove exit.
export async function collectDebtExits(
  state: SupervisorState,
  machineId: string,
): Promise<Set<string>> {
  // Join normal startup recovery. A challenge itself cannot authorize a stop.
  await state.reaping;
  const tags = new Set<string>();
  const boot = currentBootId()?.toLowerCase();
  if (!boot) return tags;
  if (
    state.closed ||
    state.journalBlocked ||
    !existsSync(state.file) ||
    readFileSync(state.file, "utf8") !== state.verifiedJournal
  )
    return tags;
  for (const e of parseJournal(state.verifiedJournal).entries) {
    if (
      e.machineId !== machineId ||
      e.bootId !== boot ||
      state.entries.get(e.tag)?.stop?.outcome === "cancel-pending" ||
      state.owns(e.tag) ||
      state.dirtyControls.has(e.tag) ||
      state.controlWrites.has(e.tag) ||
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
